// T+1 出场结算（规格说明 写死口径，保守）：
//  次日高开 ≥2% → 开盘价(竞价)卖；同日既触止损又触止盈 → 按止损计；
//  跌破信号价 −3% → 止损价卖；触及 +6% → 止盈价卖；其余 → 次日收盘卖。
//  收益统一扣 0.15% 成本。
import { getDailyKline } from './quotes.js';

export const COST = 0.0015;
export const STOP = 0.97;   // -3%
export const TAKE = 1.06;   // +6%
export const GAP = 1.02;    // 高开 +2%

export function exitRetPct(signalPrice, exitPrice) {
  return +(((exitPrice / signalPrice - 1) - COST) * 100).toFixed(2);
}

/** 纯函数：给定信号价与 T+1 日K，算出场。bar={open,high,low,close} */
export function computeExit(signalPrice, bar) {
  const stopPrice = +(signalPrice * STOP).toFixed(2);
  const takePrice = +(signalPrice * TAKE).toFixed(2);
  let exitPrice, reason;
  if (bar.open >= signalPrice * GAP) {
    exitPrice = bar.open; reason = '高开≥2%竞价卖';
  } else if (bar.low <= stopPrice) {
    // 止损优先：哪怕同日也摸过 +6%，先认亏（保守口径）
    exitPrice = stopPrice; reason = '止损-3%';
  } else if (bar.high >= takePrice) {
    exitPrice = takePrice; reason = '止盈+6%';
  } else {
    exitPrice = bar.close; reason = '次日收盘卖';
  }
  return { exit_price: exitPrice, exit_reason: reason, ret_pct: exitRetPct(signalPrice, exitPrice) };
}

/**
 * 纯函数：T+1 当日盘中出场触发判定（用快照行情 open/high/low，与 computeExit 同顺序同口径）。
 * final=true（高开/止损）：一经触发结果不再变——高开价在开盘已定，止损触价后低点只会更低且止损优先，
 * 可立即按此结算，与收盘批结算结果一致。
 * final=false（止盈）：同日若再触止损，收盘结算按止损计（保守口径），故只记触发事件待收盘确认，不提前结算。
 */
export function evaluateExitTrigger(signalPrice, q) {
  if (!q || !(q.open > 0)) return null;
  const stopPrice = +(signalPrice * STOP).toFixed(2);
  const takePrice = +(signalPrice * TAKE).toFixed(2);
  if (q.open >= signalPrice * GAP) return { exit_reason: '高开≥2%竞价卖', exit_price: q.open, final: true };
  if (q.low > 0 && q.low <= stopPrice) return { exit_reason: '止损-3%', exit_price: stopPrice, final: true };
  if (q.high > 0 && q.high >= takePrice) return { exit_reason: '止盈+6%', exit_price: takePrice, final: false };
  return null;
}

/**
 * 纯函数：当日信号盘中触线判定（展示提示专用，不落账、不改结算口径）。
 * 当日买入受 T+1 约束不能当日卖出，但价格触及 -3%/+6% 线必须当场提示用户
 * （2026-12-07 禾元生物当日浮亏 -6.6%，页面只有浮动%与止损价、无任何触线提示，用户指出）。
 * 用传入的 low/high 判定（触线即算）；同日双触按止损优先（保守）。
 * 调用方口径：当日信号传锁定之后的价格极值（全天 low 含锁定前走势，会误报），
 * 昨日信号传 T+1 当日 OHLC（全天即锁后行情）。
 * 次日出场仍由 evaluateExitTrigger / computeExit 按 T+1 当日行情判定，本函数不预判次日结果。
 */
export function intradayBreach(signalPrice, q) {
  if (!q || !(signalPrice > 0)) return null;
  const stopPrice = +(signalPrice * STOP).toFixed(2);
  const takePrice = +(signalPrice * TAKE).toFixed(2);
  if (q.low > 0 && q.low <= stopPrice) return 'stop';
  if (q.high > 0 && q.high >= takePrice) return 'take';
  return null;
}

/** 对账本里所有「已有 T+1 K线」的未结算信号逐笔结算（只追加，不改信号） */
export async function runSettlements(ledger, onSettle) {
  const pending = ledger.pendingSignals();
  let done = 0;
  for (const sig of pending) {
    let rows = ledger.getKlines(sig.code, 400);
    const fresh = ledger.klineFreshDate(sig.code);
    if (!fresh || fresh <= sig.signal_date) {
      try {
        const fetched = await getDailyKline(sig.code, 120);
        if (fetched.length) { ledger.cacheKlines(sig.code, fetched); rows = fetched; }
      } catch { continue; }
    }
    const t1 = rows.find((k) => k.date > sig.signal_date);
    if (!t1) continue; // 还没有次日数据，保持持有中
    const ex = computeExit(sig.signal_price, t1);
    const row = ledger.addSettlement(sig.id, { settle_date: t1.date, ...ex });
    if (row) { done++; onSettle?.({ ...row, code: sig.code, name: sig.name }); }
  }
  return done;
}
