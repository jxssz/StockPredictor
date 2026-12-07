// 行情层：新浪批量行情（全市场快照 + 订阅报价）/ 腾讯 fqkline 日K / 腾讯分时
// 零第三方依赖。数据源实测记录（2026-12-05 本机）：
//  - qt.gtimg.cn（腾讯批量行情）：连续全市场拉取后被限速，单请求恒定 ~21s（tarpit），不可用 → 已弃用为批量源。
//  - hq.sinajs.cn（新浪批量行情）：~1.4s/请求，需带 Referer 头，GBK 编码。
//  - 新浪 Market_Center hs_a 分页：含现价/涨幅/高低/量/额/换手/流通市值，56 页 ≈ 全市场快照主源。
//  - web.ifzq.gtimg.cn（腾讯K线/分时）：~2.4s，正常，保留。
//  拉取方式：Node 全局 fetch 直连优先，失败回退子进程 curl（curl 读 HTTPS_PROXY 代理）。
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

export async function fetchGBK(url, { referer = null, timeoutMs = 12000 } = {}) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: referer ? { Referer: referer } : {} });
    if (!r.ok) throw new Error('http ' + r.status);
    return GBK.decode(await r.arrayBuffer());
  } catch {
    return GBK.decode(await curlBuf(url, referer));
  }
}
export async function fetchJSON(url, timeoutMs = 12000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error('http ' + r.status);
    return await r.json();
  } catch {
    const buf = await curlBuf(url, null);
    return JSON.parse(buf.toString('utf8'));
  }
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
    const price = num(3), prevClose = num(2);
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
          const prevClose = +r.settlement || 0, price = +r.trade || 0;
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

// ── 腾讯日K（fqkline，单次上限 640 根） ───────────────────────
export async function getDailyKline(code, count = 260) {
  const end = new Date();
  const start = new Date(end.getTime() - count * 1.7 * 86400_000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  const p = marketPrefix(code) + code;
  const url = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=' +
    `${p},day,${fmt(start)},${fmt(end)},640,qfq`;
  const j = await fetchJSON(url);
  const node = j?.data?.[p] || {};
  const rows = node.qfqday || node.day || [];
  return rows.map((r) => ({
    date: r[0], open: +r[1], close: +r[2], high: +r[3], low: +r[4], volume: +r[5], // 量:手
  })).filter((r) => Number.isFinite(r.close) && r.close > 0);
}

// ── 腾讯分时（仅信号票/候选票订阅） ───────────────────────────
export async function getMinute(code) {
  const p = marketPrefix(code) + code;
  const j = await fetchJSON(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${p}`);
  const node = j?.data?.[p]?.data || {};
  const lines = node.data || [];
  const points = lines.map((s) => {
    const t = String(s).trim().split(/\s+/);
    return { time: t[0], price: parseFloat(t[1]), cumVol: parseFloat(t[2]) || 0 };
  }).filter((x) => Number.isFinite(x.price));
  return { date: node.date || '', points };
}

/** 分时派生：VWAP 近似、最近15分钟量能 / 前15分钟量能 */
export function minuteStats(points) {
  if (!points.length) return null;
  let pv = 0, vol = 0, prevPrice = points[0].price;
  for (const pt of points) {
    const dv = Math.max(0, pt.cumVol - vol);
    pv += pt.price * dv; vol = pt.cumVol; prevPrice = pt.price;
  }
  const vwap = vol > 0 ? pv / vol : prevPrice;
  const n = points.length;
  const volAt = (i) => (i < 0 ? 0 : points[Math.min(i, n - 1)].cumVol);
  const last15 = volAt(n - 1) - volAt(n - 16);
  const prev15 = volAt(n - 16) - volAt(n - 31);
  return {
    vwap, lastPrice: prevPrice,
    volAccel: prev15 > 0 ? last15 / prev15 : (last15 > 0 ? 9.99 : 0),
  };
}
