// 行情层：新浪批量行情（全市场快照 + 订阅报价）/ 腾讯 fqkline 日K / 腾讯分时
// 零第三方依赖。数据源实测记录（2026-12-05 本机）：
//  - qt.gtimg.cn（腾讯批量行情）：连续全市场拉取后被限速，单请求恒定 ~21s（tarpit），不可用 → 已弃用为批量源。
//  - hq.sinajs.cn（新浪批量行情）：~1.4s/请求，需带 Referer 头，GBK 编码。
//  - 新浪 Market_Center hs_a 分页：含现价/涨幅/高低/量/额/换手/流通市值，56 页 ≈ 全市场快照主源。
//  - web.ifzq.gtimg.cn（腾讯K线/分时）：~2.4s，正常，保留。
//  拉取方式：Node 全局 fetch 直连优先，失败回退子进程 curl（curl 读 HTTPS_PROXY 代理）。
// 2026-12-07 线上实测修正：腾讯 web.ifzq.gtimg.cn 对 AWS 悉尼服务器 IP 返回 WAF 501 拦截页
// （fqkline 与 minute 全灭，B 通道分钟拉取 30/30 失败、梯队日K 0/28 成功，快照被重试拖到 ~40s）。
// 故日K/分时改为「腾讯优先（501 时进程内熔断 30 分钟）→ 新浪兜底」：
//  - 新浪日K CN_MarketData.getKLineData scale=240：悉尼实测 200/0.6s，盘中不含今日 bar（与腾讯口径一致），
//    量为股（÷100 转手），价格未复权（近 15~30 日判定不受除权影响，结算口径为原始价）。
//  - 新浪分时 scale=5（5 分钟线，scale=1 返回 null）：悉尼实测可用；minuteStats 改按交易分钟偏移算
//    15 分钟量能窗口，1 分钟点与 5 分钟点同口径（见 minuteStats 注释）。
//  - 东财 push2his 悉尼初测可用但数次请求后即限流（空响应/302），不作数据源。
import { execFile } from 'node:child_process';
import { marketPrefix, limitUpPrice, limitDownPrice } from './board.js';

const GBK = new TextDecoder('gbk');

function curlBuf(url, referer, timeoutSec = 15) {
  return new Promise((resolve, reject) => {
    const args = ['-s', '-m', String(timeoutSec)];
    if (referer) args.push('-H', `Referer: ${referer}`);
    args.push(url);
    execFile('curl', args, { maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' },
      (err, buf) => (err ? reject(err) : resolve(buf)));
  });
}

// HTTP 明确拒绝（WAF 501 / 403 / 429）时 curl 走同一出口只会拿到同一拦截页，不重试 curl 直接抛，
// 错误带 .status 供上层熔断判定；网络层失败（超时/DNS/连接重置）才回退 curl（curl 读 HTTPS_PROXY）。
const httpError = (status) => { const e = new Error('http ' + status); e.status = status; return e; };
const noCurlRetry = (e) => e && (e.status === 403 || e.status === 429 || e.status === 501);

export async function fetchGBK(url, { referer = null, timeoutMs = 12000 } = {}) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: referer ? { Referer: referer } : {} });
    if (!r.ok) throw httpError(r.status);
    return GBK.decode(await r.arrayBuffer());
  } catch (e) {
    if (noCurlRetry(e)) throw e;
    return GBK.decode(await curlBuf(url, referer));
  }
}
export async function fetchJSON(url, timeoutMs = 12000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw httpError(r.status);
    return await r.json();
  } catch (e) {
    if (noCurlRetry(e)) throw e;
    const buf = await curlBuf(url, null);
    return JSON.parse(buf.toString('utf8'));
  }
}

// 腾讯 WAF 熔断：本进程内一旦收到 501，30 分钟内不再尝试腾讯 K线/分时（直接走新浪兜底），
// 避免每轮快照对 30+ 只票各白等一次拦截响应。到期后自动重试一次腾讯。
let tencentBlockUntil = 0;
async function tencentJSON(url) {
  if (Date.now() < tencentBlockUntil) throw httpError(501);
  try { return await fetchJSON(url); }
  catch (e) { if (e?.status === 501) tencentBlockUntil = Date.now() + 30 * 60_000; throw e; }
}

const SINA_REFERER = 'https://finance.sina.com.cn';

// ── 三大指数（新浪简易行情 s_ 前缀，只读；规格说明2 新增） ──────
// var hq_str_s_sh000001="上证指数,3096.99,-11.23,-0.36,成交量,成交额"
export async function getIndices() {
  const text = await fetchGBK('https://hq.sinajs.cn/list=s_sh000001,s_sz399001,s_sz399006', { referer: SINA_REFERER });
  const out = [];
  for (const m of text.matchAll(/hq_str_s_(?:sh|sz)(\d{6})="([^"]*)"/g)) {
    const f = m[2].split(',');
    if (f.length < 4) continue;
    out.push({ code: m[1], name: f[0], price: parseFloat(f[1]) || 0, pct: parseFloat(f[3]) || 0 });
  }
  return out;
}

// ── 新浪批量行情（订阅票高频刷新用） ──────────────────────────
// var hq_str_sh600519="名称,今开,昨收,现价,最高,最低,买,卖,量(股),额(元),...,日期,时间,..."
export function parseSinaQuotes(text) {
  const out = [];
  for (const m of text.matchAll(/hq_str_(?:sh|sz|bj)(\d{6})="([^"]*)"/g)) {
    const f = m[2].split(',');
    if (f.length < 32 || !f[3]) continue;
    const num = (i) => { const v = parseFloat(f[i]); return Number.isFinite(v) ? v : 0; };
    const prevClose = num(2);
    const price = num(3) || prevClose; // 盘前/无成交时新浪现价为 0，回退昨收（否则浮动会算出 -100%）
    const code = m[1], name = f[0];
    out.push({
      code, name, open: num(1), prevClose, price, high: num(4), low: num(5),
      volume: Math.round(num(8) / 100), // 股 -> 手
      amountWan: Math.round(num(9) / 10000),
      pct: prevClose ? +((price / prevClose - 1) * 100).toFixed(2) : 0,
      time: (f[30] || '').replaceAll('-', '') + (f[31] || '').replaceAll(':', ''),
      turnoverPct: 0, floatCapYi: 0, mktCapYi: 0, volRatio: 0,
      limitUp: limitUpPrice(prevClose, code, name), limitDown: limitDownPrice(prevClose, code, name),
    });
  }
  return out;
}

export async function getQuotes(codes, { batch = 100, concurrency = 8 } = {}) {
  const chunks = [];
  for (let i = 0; i < codes.length; i += batch) chunks.push(codes.slice(i, i + batch));
  const results = new Map();
  let idx = 0;
  async function worker() {
    while (idx < chunks.length) {
      const part = chunks[idx++];
      const q = part.map((c) => marketPrefix(c) + c).join(',');
      try {
        const text = await fetchGBK(`https://hq.sinajs.cn/list=${q}`, { referer: SINA_REFERER });
        for (const row of parseSinaQuotes(text)) results.set(row.code, row);
      } catch { /* 单片失败跳过 */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length || 1) }, worker));
  return results;
}

// ── 全市场快照 + 代码表（新浪 Market_Center hs_a 分页） ──────
// 字段：code/name/trade(现价)/changepercent/open/high/low/settlement(昨收)/volume(股)
//       amount(元)/turnoverratio(%)/nmc(流通市值,万元)
const SEED_CODES = ('600519,601318,300750,600036,000333,000858,600900,601166,601899,600030,' +
  '600276,601398,600887,300059,000651,300760,002594,601328,600309,000725,600919,002475,' +
  '300124,601288,002415,000568,601012,601088,601816,000001,600000,601857,600028,601988').split(',');

export async function getMarketSnapshot() {
  const pages = Array.from({ length: 60 }, (_, i) => i + 1);
  const quotes = new Map(); const universe = [];
  let idx = 0;
  async function worker() {
    while (idx < pages.length) {
      const page = pages[idx++];
      try {
        const url = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/' +
          `Market_Center.getHQNodeData?page=${page}&num=100&sort=symbol&asc=1&node=hs_a`;
        const rows = await fetchJSON(url);
        if (!Array.isArray(rows)) continue;
        for (const r of rows) {
          if (!/^\d{6}$/.test(r.code)) continue;
          universe.push({ code: r.code, name: r.name });
          const prevClose = +r.settlement || 0, price = +r.trade || prevClose; // 无成交时 trade 为 0，回退昨收
          quotes.set(r.code, {
            code: r.code, name: r.name, price, prevClose, open: +r.open || 0,
            high: +r.high || 0, low: +r.low || 0,
            volume: Math.round((+r.volume || 0) / 100),
            amountWan: Math.round((+r.amount || 0) / 10000),
            pct: +r.changepercent || 0, turnoverPct: +r.turnoverratio || 0,
            floatCapYi: Math.round((+r.nmc || 0) / 100) / 100, // 万元 -> 亿
            mktCapYi: Math.round((+r.mktcap || 0) / 100) / 100,
            time: '', volRatio: 0,
            limitUp: prevClose ? limitUpPrice(prevClose, r.code, r.name) : 0,
            limitDown: prevClose ? limitDownPrice(prevClose, r.code, r.name) : 0,
          });
        }
      } catch { /* 单页失败跳过 */ }
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
  if (quotes.size < 500) return { quotes: await getQuotes(SEED_CODES), universe: SEED_CODES.map((code) => ({ code, name: '' })) };
  return { quotes, universe };
}

// ── 日K：腾讯 fqkline 优先（qfq，单次上限 640 根），新浪 getKLineData 兜底 ──
// 两源盘中均不含今日 bar（收盘后才有），结算/形态口径一致；新浪量为股，÷100 转手。
export function parseSinaDailyRows(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map((r) => ({
    date: r.day, open: +r.open, close: +r.close, high: +r.high, low: +r.low,
    volume: Math.round((+r.volume || 0) / 100),
  })).filter((r) => r.date && Number.isFinite(r.close) && r.close > 0);
}

async function getDailyKlineSina(code, count) {
  const p = marketPrefix(code) + code;
  const url = 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/' +
    `CN_MarketData.getKLineData?symbol=${p}&scale=240&ma=no&datalen=${Math.min(count, 640)}`;
  return parseSinaDailyRows(await fetchJSON(url));
}

export async function getDailyKline(code, count = 260) {
  const end = new Date();
  const start = new Date(end.getTime() - count * 1.7 * 86400_000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  const p = marketPrefix(code) + code;
  const url = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=' +
    `${p},day,${fmt(start)},${fmt(end)},640,qfq`;
  try {
    const j = await tencentJSON(url);
    const node = j?.data?.[p] || {};
    const rows = (node.qfqday || node.day || []).map((r) => ({
      date: r[0], open: +r[1], close: +r[2], high: +r[3], low: +r[4], volume: +r[5], // 量:手
    })).filter((r) => Number.isFinite(r.close) && r.close > 0);
    if (rows.length) return rows;
    throw new Error('tencent kline empty');
  } catch {
    const rows = await getDailyKlineSina(code, count);
    if (rows.length) return rows;
    throw new Error('daily kline unavailable (tencent+sina)');
  }
}

// ── 分时：腾讯 minute 优先（1 分钟点），新浪 5 分钟线兜底 ──────
// 两源统一输出 {date:'YYYYMMDD', points:[{time:'HHMM', price, cumVol}]}。
export function parseSinaMinuteRows(arr) {
  if (!Array.isArray(arr) || !arr.length) return { date: '', points: [] };
  const latestDay = String(arr[arr.length - 1].day || '').slice(0, 10);
  let cum = 0;
  const points = arr
    .filter((r) => String(r.day || '').startsWith(latestDay))
    .map((r) => {
      cum += +r.volume || 0; // 股，累计口径与腾讯 cumVol 一致（量纲在比值/VWAP 中抵消）
      return { time: String(r.day).slice(11, 16).replace(':', ''), price: +r.close, cumVol: cum };
    })
    .filter((x) => /^\d{4}$/.test(x.time) && Number.isFinite(x.price));
  return { date: latestDay.replaceAll('-', ''), points };
}

async function getMinuteSina(code) {
  const p = marketPrefix(code) + code;
  const url = 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/' +
    `CN_MarketData.getKLineData?symbol=${p}&scale=5&ma=no&datalen=80`;
  return parseSinaMinuteRows(await fetchJSON(url));
}

export async function getMinute(code) {
  const p = marketPrefix(code) + code;
  try {
    const j = await tencentJSON(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${p}`);
    const node = j?.data?.[p]?.data || {};
    const lines = node.data || [];
    const points = lines.map((s) => {
      const t = String(s).trim().split(/\s+/);
      return { time: t[0], price: parseFloat(t[1]), cumVol: parseFloat(t[2]) || 0 };
    }).filter((x) => Number.isFinite(x.price));
    if (points.length) return { date: node.date || '', points };
    throw new Error('tencent minute empty');
  } catch {
    const out = await getMinuteSina(code);
    if (out.points.length) return out;
    throw new Error('minute unavailable (tencent+sina)');
  }
}

/** 交易分钟偏移：09:30→0、11:30→120、13:00→120、15:00→240（午休不计入 15 分钟窗口） */
export function tradingOffsetOf(hhmm) {
  const t = (+String(hhmm).slice(0, 2)) * 60 + (+String(hhmm).slice(2, 4));
  return t <= 690 ? t - 570 : 120 + (t - 780);
}

/** 分时派生：VWAP 近似、最近15分钟量能 / 前15分钟量能（按交易分钟窗口，1 分钟/5 分钟点同口径） */
export function minuteStats(points) {
  if (!points.length) return null;
  let pv = 0, vol = 0, prevPrice = points[0].price;
  for (const pt of points) {
    const dv = Math.max(0, pt.cumVol - vol);
    pv += pt.price * dv; vol = pt.cumVol; prevPrice = pt.price;
  }
  const vwap = vol > 0 ? pv / vol : prevPrice;
  // 按交易分钟偏移取累计量：1 分钟点时与原「15 个点」口径完全一致（偏移差 15 = 15 个点间隔），
  // 5 分钟点时自动变为最近 3 根 vs 前 3 根；窗口起点之前无点时取 0（早盘截断口径同原实现）。
  const offsets = points.map((pt) => tradingOffsetOf(pt.time));
  const volAtOffset = (target) => {
    let v = 0;
    for (let i = 0; i < points.length; i++) { if (offsets[i] <= target) v = points[i].cumVol; else break; }
    return v;
  };
  const lastOff = offsets[offsets.length - 1];
  const last15 = volAtOffset(lastOff) - volAtOffset(lastOff - 15);
  const prev15 = volAtOffset(lastOff - 15) - volAtOffset(lastOff - 30);
  return {
    vwap, lastPrice: prevPrice,
    // prev15=0（无对照窗口量）时倍数无定义，记 0 不放行——旧兜底 9.99 让早盘量能闸门形同虚设（2026-12-09 修复）
    volAccel: prev15 > 0 ? last15 / prev15 : 0,
  };
}
