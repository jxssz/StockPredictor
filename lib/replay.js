// 回放数据层（规格说明2 新增，全部只读）：交易日历、某日复盘重构、当日分时/降级四点。
// 不写账本、不发信号；日K只读账本缓存，缺失时拉腾讯日K（不回写缓存，保持 GET 只读）。
import { getDailyKline, getMinute } from './quotes.js';
import { boardOf, limitUpPrice, intradayRange } from './board.js';

const hmToMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };

/** 最近 N 个交易日（以茅台日K为日历基准，与 engine 的 dataDate 口径一致） */
export async function getTradingDates(ledger, count = 60) {
  let rows = ledger.getKlines('600519', 500);
  if (rows.length < 30) {
    try { const fetched = await getDailyKline('600519', 500); if (fetched.length > rows.length) rows = fetched; } catch { /* 用已有缓存 */ }
  }
  const dates = [...new Set(rows.map((r) => r.date))].sort();
  return dates.slice(-count);
}

async function klinesFor(ledger, code, limit = 200) {
  let rows = ledger.getKlines(code, limit);
  if (!rows.length) {
    try { rows = await getDailyKline(code, 120); } catch { rows = []; }
  }
  return rows;
}

const sealedOn = (rows, i, code, name) =>
  i > 0 && rows[i].close >= limitUpPrice(rows[i - 1].close, code, name) * 0.995;

/**
 * 重构某一个交易日的复盘视图。
 * - 信号：账本原文（含 T+1 结算），永远精确。
 * - 当日（engine.dataDate）：直接用引擎实时口径的情绪/梯队/候选。
 * - 历史日：用账本日K缓存重构情绪/梯队/候选（approx=true，样本=缓存覆盖的代码数），
 *   与引擎同规则：封板 close≥涨停*0.995 口径近似、梯队连板倒数、候选=涨幅[1%,通道下限)+贴顶。
 */
export async function buildReplayDay({ ledger, engine, date, nameOf }) {
  const signals = ledger.listSignals({ date, limit: 1000 });
  if (engine && engine.dataDate === date && engine.sentiment) {
    return {
      date, isCurrent: true, approx: false,
      sentiment: engine.sentiment, ladder: engine.ladder, candidates: engine.candidates,
      signals,
    };
  }
  const codes = ledger.klineCodes();
  let limitUp = 0, broken = 0, covered = 0;
  const sealedList = [];
  const candList = [];
  for (const code of codes) {
    const rows = ledger.getKlines(code, 200);
    const i = rows.findIndex((r) => r.date === date);
    if (i <= 0) continue;
    covered++;
    const bar = rows[i], prev = rows[i - 1];
    const name = nameOf(code);
    const lu = limitUpPrice(prev.close, code, name);
    const pct = prev.close ? +((bar.close / prev.close - 1) * 100).toFixed(2) : 0;
    if (bar.close >= lu * 0.999) {
      limitUp++;
      let boards = 0;
      for (let j = i; j > 0; j--) { if (sealedOn(rows, j, code, name)) boards++; else break; }
      sealedList.push({ code, name, boards: Math.max(1, boards), pct, price: bar.close });
    } else if (bar.high >= lu * 0.999) broken++;
    // 候选（日K口径复现）：涨幅 [1%, 通道下限) + 收盘贴近日高
    // 候选分与实盘同口径：离触发距离 60 + 昨日板状态 15 + 市值未知 8（回放无市值字段）
    const r = intradayRange(code);
    if (pct >= 1 && pct < r.min && bar.close >= bar.high * 0.97) {
      const prevLu = i >= 2 ? limitUpPrice(rows[i - 2].close, code, name) : 0;
      const prevScore = sealedOn(rows, i - 1, code, name) ? 15 : (prevLu && prev.high >= prevLu * 0.999 ? 10 : 5);
      candList.push({
        code, name, board: boardOf(code).name, price: bar.close, pct,
        trigger: `涨幅达 ${r.min}% 且突破日内高点 ${bar.high}，同时 15 分钟量能 ≥ 前 15 分钟 1.8 倍、站上分时均价 → 转盘中上车信号`,
        score: Math.round((pct / r.min) * 60 + prevScore + 8),
      });
    }
  }
  const breakRate = limitUp + broken ? Math.round(broken / (limitUp + broken) * 1000) / 10 : 0;
  const frozen = limitUp < 25 || breakRate > 50;
  const sentiment = {
    limitUp, broken, breakRate, frozen,
    level: frozen ? '冰点' : (limitUp >= 60 && breakRate < 30 ? '高潮' : (limitUp >= 30 ? '发酵' : '分歧')),
    gateNote: frozen ? '情绪闸门开启：仅竞价通道可发 1 只「冰点试错」，盘中/尾盘通道关闭' : '情绪闸门未触发',
  };
  const groups = new Map();
  for (const s of sealedList) {
    if (!groups.has(s.boards)) groups.set(s.boards, []);
    groups.get(s.boards).push({ code: s.code, name: s.name, board: boardOf(s.code).name, pct: s.pct, price: s.price });
  }
  const ladder = [...groups.entries()].sort((a, b) => b[0] - a[0])
    .map(([boards, items]) => ({ boards, items: items.slice(0, 30) }));
  candList.sort((a, b) => b.score - a.score);
  return {
    date, isCurrent: false, approx: true, covered,
    sentiment, ladder, candidates: candList.slice(0, 5), signals,
  };
}

/** 日K四点降级分时：开盘→(先低后高/先高后低)→收盘，明确标注 degraded */
function degradedPoints(bar) {
  const { open, high, low, close } = bar;
  const mid = close >= open
    ? [{ time: '1030', price: low }, { time: '1330', price: high }]
    : [{ time: '1030', price: high }, { time: '1330', price: low }];
  return [{ time: '0930', price: open }, ...mid, { time: '1500', price: close }];
}

/**
 * 若干只票在某日的分时序列。
 * 最新交易日优先用腾讯真实分时（返回日期必须与所选日期一致，否则降级）；
 * 历史日期直接按日K四点降级并标注。prevClose 一并返回（算当时涨幅用）。
 */
export async function getReplayMinutes({ ledger, date, codes, latestDate }) {
  const items = [];
  let idx = 0;
  async function worker() {
    while (idx < codes.length) {
      const code = codes[idx++];
      const rows = await klinesFor(ledger, code, 200);
      const i = rows.findIndex((r) => r.date === date);
      const bar = i >= 0 ? rows[i] : null;
      const prevClose = i > 0 ? rows[i - 1].close : null;
      let points = null, degraded = true;
      if (date === latestDate) {
        try {
          const m = await getMinute(code);
          if (m.points.length && m.date === date.replaceAll('-', '')) {
            points = m.points.map((p) => ({ time: p.time, price: p.price }));
            degraded = false;
          }
        } catch { /* 降级 */ }
      }
      if (!points && bar) points = degradedPoints(bar);
      items.push({ code, degraded, prevClose, points: points || [] });
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, codes.length || 1) }, worker));
  items.sort((a, b) => codes.indexOf(a.code) - codes.indexOf(b.code));
  return { date, degraded: items.some((x) => x.degraded), items };
}

export { hmToMin };
