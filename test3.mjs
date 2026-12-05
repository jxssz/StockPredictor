// test3.mjs — 竞价通道口径对齐自检（2026-12-05）
// 断言：①昨涨停/断板样本能进 preAuction 且能被实盘 A 通道锁定；
//       ②昨未涨停/未断板的票即使竞价高开达标也不发 A 信号；
//       ③scanReplay 的 A 通道源码不再含「当日收红」事后条件。
// 全程用真实 Ledger（临时目录）+ 构造日K/行情，不联网。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from './lib/ledger.js';
import { Engine, boardStatusAt, prevBoardStatus } from './lib/engine.js';

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? '  ok ' : '  FAIL ') + msg); if (!cond) fails++; };
const today = new Date().toLocaleDateString('sv-SE');

/** 最近 n 个工作日（升序，不含今日） */
function weekdays(n) {
  const out = []; const d = new Date();
  while (out.length < n) { d.setDate(d.getDate() - 1); const w = d.getDay(); if (w !== 0 && w !== 6) out.push(d.toLocaleDateString('sv-SE')); }
  return out.reverse();
}
/** 含今日的最近 n 个工作日（升序，最后一日为 dataDate 占位） */
function weekdaysIncl(n, lastDate) {
  const out = [lastDate]; const d = new Date(lastDate + 'T12:00:00');
  while (out.length < n) { d.setDate(d.getDate() - 1); const w = d.getDay(); if (w !== 0 && w !== 6) out.push(d.toLocaleDateString('sv-SE')); }
  return out.reverse();
}
const bar = (date, open, close, high, low, volume) => ({ date, open, close, high, low, volume });

/** 构造日K：前段平收 10.00/量 10000，最后一根按 lastBar 覆盖 */
function series(dates, lastBar, midVol = 10000) {
  return dates.map((d, i) => (i === dates.length - 1
    ? bar(d, lastBar.open, lastBar.close, lastBar.high, lastBar.low, lastBar.volume)
    : bar(d, 10, 10, 10.1, 9.9, midVol)));
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3-'));
const ledger = new Ledger(dir);
const dates = weekdays(12); // 已完成交易日，最后一日 = 昨日

// A 600001：昨日涨停（前收 10.00 → 涨停价 11.00，收 11.00 封住）
const rowsA = series(dates, { open: 10.5, close: 11.0, high: 11.0, low: 10.4, volume: 20000 });
// B 000002：昨日 +5%（收 10.50、高 10.60，未摸涨停 11.00）→ 无板状态
const rowsB = series(dates, { open: 10.1, close: 10.5, high: 10.6, low: 10.0, volume: 20000 });
// C 600003：昨日断板（高 11.00 摸涨停，收 10.60 未封）
const rowsC = series(dates, { open: 10.8, close: 10.6, high: 11.0, low: 10.5, volume: 15000 });
ledger.cacheKlines('600001', rowsA);
ledger.cacheKlines('000002', rowsB);
ledger.cacheKlines('600003', rowsC);

console.log('[unit] boardStatusAt / prevBoardStatus');
ok(prevBoardStatus(rowsA, '600001', '测试甲') === '涨停', 'A 昨日判定为涨停');
ok(prevBoardStatus(rowsB, '000002', '测试乙') === null, 'B 昨日无板状态');
ok(prevBoardStatus(rowsC, '600003', '测试丙') === '断板', 'C 昨日判定为断板');
ok(boardStatusAt(rowsA, 0, '600001', '测试甲') === null, 'index 越界返回 null');

const q = (code, name, open, prevClose, price, volume, amountWan) => ({
  code, name, open, prevClose, price, high: +(price * 1.01).toFixed(2), low: +(price * 0.99).toFixed(2),
  volume, amountWan, pct: +((price / prevClose - 1) * 100).toFixed(2), turnoverPct: 2, floatCapYi: 100, time: '',
});
const engine = new Engine(ledger, () => {});
engine.mode = 'live'; engine.dataDate = today; engine.sentiment = { frozen: false };
engine.quotes = new Map([
  ['600001', q('600001', '测试甲', 11.22, 11.0, 11.22, 6000, 6000)],   // 高开 +2.0%
  ['000002', q('000002', '测试乙', 10.71, 10.5, 10.71, 6000, 6000)],   // 高开 +2.0%（达标但昨无板）
  ['600003', q('600003', '测试丙', 10.81, 10.6, 10.81, 3000, 3000)],   // 高开 +2.0%
]);

console.log('[preAuction] 实盘口径（目标日 = 昨日）');
await engine.buildPreAuction();
const pa = engine.preAuction;
const paA = pa.find((x) => x.code === '600001');
const paC = pa.find((x) => x.code === '600003');
ok(!!paA && paA.prevStatus === '涨停', '① A 进入 preAuction 且 prevStatus=涨停');
ok(!!paC && paC.prevStatus === '断板', '① C 进入 preAuction 且 prevStatus=断板');
ok(!pa.some((x) => x.code === '000002'), '② B 不进 preAuction（昨无板）');
ok(pa.length <= 20 && pa.every((x) => x.note === '09:25 竞价确认后锁定' && x.code && x.name && x.board && x.prevStatus),
  'preAuction 字段齐全 {code,name,board,prevStatus,note} 且 ≤20 只');
ok(engine.state().preAuction === pa, 'state() 输出含 preAuction');

console.log('[scanAuction] 实盘 A 通道前置');
await engine.scanAuction(today);
const sigs = ledger.listSignals({ date: today }).filter((s) => s.channel === 'auction');
ok(sigs.some((s) => s.code === '600001'), '① A 被 A 通道锁定为信号');
ok(sigs.some((s) => s.code === '600003'), '① C（断板）被 A 通道锁定为信号');
ok(!sigs.some((s) => s.code === '000002'), '② B 高开达标但昨无板 → 不发 A 信号');
const sigA = sigs.find((s) => s.code === '600001');
ok(!!sigA && sigA.reason.includes('昨涨停'), 'A 信号 reason 含「昨涨停」');

console.log('[preAuction] 回放口径（目标日 = dataDate 前一交易日）');
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3r-'));
const ledger2 = new Ledger(dir2);
const datesR = weekdaysIncl(25, '2026-12-04'); // dataDate = 2026-12-04（周五）
// D 600004：倒数第二根（dataDate 前一日）涨停，最后一根（dataDate）收 11.50 未封板
const rowsD = datesR.map((d, i) => {
  if (i === datesR.length - 2) return bar(d, 10.5, 11.0, 11.0, 10.4, 20000);
  if (i === datesR.length - 1) return bar(d, 11.2, 11.5, 11.8, 11.1, 9000);
  return bar(d, 10, 10, 10.1, 9.9, 10000);
});
ledger2.cacheKlines('600004', rowsD);
const engine2 = new Engine(ledger2, () => {});
engine2.mode = 'replay'; engine2.dataDate = '2026-12-04'; engine2.sentiment = { frozen: false };
engine2.quotes = new Map([['600004', q('600004', '测试丁', 11.2, 11.0, 11.5, 9000, 4000)]]);
await engine2.buildPreAuction();
const paD = engine2.preAuction.find((x) => x.code === '600004');
ok(!!paD && paD.prevStatus === '涨停', '回放 preAuction：D 以 dataDate 前一日涨停入选');

console.log('[source] scanReplay A 通道去事后视角');
const src = fs.readFileSync(new URL('./lib/engine.js', import.meta.url), 'utf8');
const aStart = src.indexOf('const prevStatus = boardStatusAt', src.indexOf('async scanReplay()'));
const aEnd = src.indexOf('if (gate) continue', aStart);
const aSeg = src.slice(aStart, aEnd);
ok(aStart > 0 && aEnd > aStart, '定位到回放 A 通道代码段');
ok(!/bar\.close\s*>\s*bar\.open/.test(aSeg), '③ 回放 A 通道不再含 bar.close > bar.open（当日收红）');
ok(/boardStatusAt\(rows, n - 2/.test(aSeg), '③ 回放 A 通道改用 boardStatusAt(昨日涨停/断板)');
const poolSeg = src.slice(src.indexOf('async _fetchReplayPool()'), src.indexOf('async scanReplay()'));
ok(!/b\.amountWan - a\.amountWan/.test(poolSeg) && /rows\.length - 2/.test(poolSeg),
  '③ 回放选池按昨日（倒数第二根）成交量排序，不用当日 amountWan');

console.log(fails ? `\n${fails} FAILURES` : '\nALL TEST3 PASSED');
process.exit(fails ? 1 : 0);
