// T+1 出场结算（规格说明 写死口径，保守）：
//  次日高开 ≥2% → 开盘价(竞价)卖；同日既触止损又触止盈 → 按止损计；
//  跌破信号价 −3% → 止损价卖；触及 +6% → 止盈价卖；其余 → 次日收盘卖。
//  收益统一扣 0.15% 成本。
import { getDailyKline } from './quotes.js';

export const COST = 0.0015;
export const STOP = 0.97;   // -3%
export const TAKE = 1.06;   // +6%
export const GAP = 1.02;    // 高开 +2%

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
  const ret_pct = +(((exitPrice / signalPrice - 1) - COST) * 100).toFixed(2);
  return { exit_price: exitPrice, exit_reason: reason, ret_pct };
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
