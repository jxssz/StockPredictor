// test3.mjs — 竞价通道口径对齐自检（2026-12-05）
// 断言：①昨涨停/断板样本能进 preAuction 且能被实盘 A 通道锁定；
//       ②昨未涨停/未断板的票即使竞价高开达标也不发 A 信号；
//       ③scanReplay 的 A 通道源码不再含「当日收红」事后条件。
// 全程用真实 Ledger（临时目录）+ 构造日K/行情，不联网。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from './lib/ledger.js';
import { Engine, boardStatusAt, prevBoardStatus, hardFilter, channelRemain, pausedChannels, bExpectationScore, selectByExpectation, CHANNEL_CAPS, channelCaps, recomputeDisplayScore, scoreFormulaOf, ladderStale, bGateBlock, highAgeMinutes, confirmDecision, fastPathDecision, sectorStatsOf, isSectorLeader } from './lib/engine.js';
import { isMainBoard } from './lib/board.js';
import { parseSinaDailyRows, parseSinaMinuteRows, minuteStats, tradingOffsetOf } from './lib/quotes.js';
import { evaluateExitTrigger, exitRetPct, intradayBreach } from './lib/settle.js';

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
await engine.buildPreAuction(560); // 模拟 09:20（过 09:35 后实盘不再构建）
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

console.log('[scanAuction] 闸门按当日累计扣减（2026-12-07 修复）');
{
  // 冰点：09:25 先发 1 只，09:30 第二次扫描不许再发（合计 ≤1）
  const dirG = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3g-'));
  const ledgerG = new Ledger(dirG);
  ledgerG.cacheKlines('600011', series(dates, { open: 10.5, close: 11.0, high: 11.0, low: 10.4, volume: 20000 })); // 昨涨停
  ledgerG.cacheKlines('600013', series(dates, { open: 10.8, close: 10.6, high: 11.0, low: 10.5, volume: 15000 })); // 昨断板
  const engG = new Engine(ledgerG, () => {});
  engG.mode = 'live'; engG.dataDate = today; engG.sentiment = { frozen: true };
  const qA2 = q('600011', '测试门甲', 11.22, 11.0, 11.22, 6000, 6000);
  const qC2 = q('600013', '测试门丙', 10.81, 10.6, 10.81, 3000, 3000);
  await engG.scanAuction(today, [qA2]);
  ok(ledgerG.listSignals({ date: today }).filter((s) => s.channel === 'auction').length === 1, '冰点第一次扫描发 1 只');
  await engG.scanAuction(today, [qC2]);
  const gSigs = ledgerG.listSignals({ date: today }).filter((s) => s.channel === 'auction');
  ok(gSigs.length === 1 && !gSigs.some((s) => s.code === '600013'), '冰点第二次扫描合计仍 1 只（按当日累计扣减）');
  const gSig = gSigs[0];
  ok(gSig && /^\d{2}:\d{2}$/.test(gSig.signal_time), '实盘信号 signal_time 为 HH:MM 实际时刻格式');

  // 非冰点：上限 3 只同样按当日累计（分三次扫描 2+1+1 → 合计 3）
  const dirH = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3h-'));
  const ledgerH = new Ledger(dirH);
  const codesH = ['600021', '600022', '600023', '600024'];
  for (const c of codesH) ledgerH.cacheKlines(c, series(dates, { open: 10.5, close: 11.0, high: 11.0, low: 10.4, volume: 20000 }));
  const engH = new Engine(ledgerH, () => {});
  engH.mode = 'live'; engH.dataDate = today; engH.sentiment = { frozen: false };
  const qH = (c) => q(c, '测试累' + c.slice(-2), 11.22, 11.0, 11.22, 6000, 6000);
  await engH.scanAuction(today, [qH('600021'), qH('600022')]);
  await engH.scanAuction(today, [qH('600023')]);
  await engH.scanAuction(today, [qH('600024')]);
  ok(ledgerH.listSignals({ date: today }).filter((s) => s.channel === 'auction').length === 3,
    '非冰点分三次扫描合计封顶 3 只');
}

console.log('[buildLadder] 缓存K线 + 快照拼今日 bar 数连板（2026-12-07 修复）');
{
  const dirL = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3l-'));
  const ledgerL = new Ledger(dirL);
  const d3 = weekdays(3); // [d-3, d-2, d-1] 升序，均为今日之前的工作日
  // 600900：d-2 涨停（10→11）、d-1 涨停（11→12.1），今日再封（12.1→13.31）→ 应为 3 连板
  ledgerL.cacheKlines('600900', [
    bar(d3[0], 10, 10, 10.1, 9.9, 10000),
    bar(d3[1], 10.5, 11.0, 11.0, 10.4, 12000),
    bar(d3[2], 11.5, 12.1, 12.1, 11.4, 13000),
  ]);
  // 600901：历史平收，今日首板 → 应为 1 连板
  ledgerL.cacheKlines('600901', [
    bar(d3[0], 10, 10, 10.1, 9.9, 10000),
    bar(d3[1], 10, 10, 10.1, 9.9, 10000),
    bar(d3[2], 10, 10, 10.1, 9.9, 10000),
  ]);
  const engL = new Engine(ledgerL, () => {});
  engL.dataDate = today;
  const qL = (code, name, open, prevClose, price, high, low, amountWan) => ({
    code, name, open, prevClose, price, high, low, volume: 5000, amountWan,
    pct: +((price / prevClose - 1) * 100).toFixed(2), turnoverPct: 2, floatCapYi: 100, time: '',
  });
  engL.quotes = new Map([
    ['600900', qL('600900', '测试梯甲', 13.0, 12.1, 13.31, 13.31, 12.9, 6000)],
    ['600901', qL('600901', '测试梯乙', 10.8, 10.0, 11.0, 11.0, 10.7, 5000)],
  ]);
  await engL.buildLadder();
  const g3 = engL.ladder.find((g) => g.boards === 3);
  const g1 = engL.ladder.find((g) => g.boards === 1);
  ok(!!g3 && g3.items.some((i) => i.code === '600900'), '梯队：连续封板票算出 boards=3');
  ok(!!g1 && g1.items.some((i) => i.code === '600901'), '梯队：今日首板票算出 boards=1');
}

console.log('[signal_time] 展示层口径（实盘=created_at 实际时刻 / demo=模拟时刻）');
{
  const dirT = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3t-'));
  const ledgerT = new Ledger(dirT);
  const engT = new Engine(ledgerT, () => {});
  engT.mode = 'live'; engT.dataDate = today;
  const hhmmBefore = new Date().toTimeString().slice(0, 5);
  // 存量造假形态：账本 signal_time 写名义 09:25，但实际写入时刻为现在
  ledgerT.addSignal({
    signal_date: today, signal_time: '09:25', code: '600031', name: '测试时甲', board: '主板',
    channel: 'auction', signal_price: 10, score: 80, reason: '存量名义时间', demo: 0,
  });
  ledgerT.addSignal({
    signal_date: today, signal_time: '09:25', code: '600032', name: '测试时乙', board: '主板',
    channel: 'auction', signal_price: 10, score: 80, reason: 'demo 模拟时间', demo: 1,
  });
  const hhmmAfter = new Date().toTimeString().slice(0, 5);
  const out = engT.state().signals;
  const live = out.find((s) => s.code === '600031');
  const demo = out.find((s) => s.code === '600032');
  ok(!!live && (live.signal_time === hhmmBefore || live.signal_time === hhmmAfter),
    '实盘信号 state 输出 = created_at 实际时刻（非名义 09:25）');
  ok(!!demo && demo.signal_time === '09:25', 'demo 信号 state 输出保持模拟时刻 09:25');
  const raw = ledgerT.listSignals({ date: today }).find((s) => s.code === '600031');
  ok(!!raw && raw.signal_time === '09:25', '账本原值未被改动（append-only，只改展示层）');
}

console.log('[b-scan] B 通道评估摘要透出（2026-12-07 可观测性）');
{
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3b-'));
  const engB = new Engine(new Ledger(dirB), () => {});
  ok('bScan' in engB.state() && engB.state().bScan === null, 'state() 含 bScan 字段（未评估时为 null）');
  const out = engB._finishBScan({
    at: new Date().toISOString(), time: '10:52', gate: false, windowOpen: true, poolCount: 3000,
    preCount: 30, evaluated: 30, alreadyEmitted: 0, minuteOk: 28, minuteFail: 2, statsNull: 0,
    belowVolAccel: 28, belowVwap: 0, emitted: 0,
    volAccelTop: [
      { code: '600001', name: '测试量甲', pct: 3.1, volAccel: 0.92, vwapOk: true },
      { code: '600002', name: '测试量乙', pct: 2.8, volAccel: 0.35, vwapOk: true },
    ],
    note: '',
  });
  ok(out.volAccelMax === 0.92 && out.volAccelTop[0].code === '600001', 'volAccelMax 取入围最高值且 top 按量能降序');
  ok(out.note.includes('未达1.8'), '无信号结论写明量能未达 1.8（可审计）');
  ok(engB.state().bScan === out, 'state() 透出最近一轮 bScan 摘要');
  const gateOut = engB._finishBScan({
    at: new Date().toISOString(), time: '09:31', gate: true, windowOpen: true, poolCount: 3000,
    preCount: 0, evaluated: 0, alreadyEmitted: 0, minuteOk: 0, minuteFail: 0, statsNull: 0,
    belowVolAccel: 0, belowVwap: 0, emitted: 0, volAccelTop: [], note: '',
  });
  ok(gateOut.note.includes('冰点闸门关闭'), '冰点时结论写明闸门关闭（与量能未达可区分）');
  const bSeg = src.slice(src.indexOf('async scanLive()'), src.indexOf('async scanAuction'));
  ok(bSeg.includes('this._finishBScan(bInfo)') && src.includes('[b-scan]'), 'B 评估每轮收尾打 [b-scan] 日志');
  ok(bSeg.includes('stats.volAccel < 1.8') && bSeg.includes('minuteFail'), 'B 阈值 1.8 不变且分钟拉取失败计数留痕');
}

console.log('[quotes] 新浪兜底解析与量能窗口（2026-12-07 腾讯 WAF 拦截修复）');
{
  const daily = parseSinaDailyRows([
    { day: '2026-12-04', open: '10.00', high: '11.00', low: '9.90', close: '11.00', volume: '1234500' },
    { day: '2026-12-03', open: '10.00', high: '10.10', low: '9.90', close: '0', volume: '100' },
  ]);
  ok(daily.length === 1 && daily[0].date === '2026-12-04' && daily[0].close === 11 && daily[0].volume === 12345,
    '新浪日K解析：股转手、无效收盘剔除');
  ok(parseSinaDailyRows(null).length === 0, '新浪日K null 响应解析为空（走失败路径）');

  const mins = parseSinaMinuteRows([
    { day: '2026-12-04 14:55:00', open: '9.9', high: '10', low: '9.9', close: '10', volume: '1000' },
    { day: '2026-12-07 09:35:00', open: '10', high: '10.2', low: '10', close: '10.1', volume: '3000' },
    { day: '2026-12-07 09:40:00', open: '10.1', high: '10.3', low: '10.1', close: '10.2', volume: '5000' },
  ]);
  ok(mins.date === '20261207' && mins.points.length === 2 && mins.points[0].time === '0935' && mins.points[1].cumVol === 8000,
    '新浪5分钟解析：只取最新日、累计量递增、日期 YYYYMMDD');

  ok(tradingOffsetOf('0930') === 0 && tradingOffsetOf('1130') === 120 && tradingOffsetOf('1300') === 120 && tradingOffsetOf('1500') === 240,
    '交易分钟偏移：午休不计入窗口');

  // 1 分钟点：前 15 分钟每分钟 100、最近 15 分钟每分钟 200 → volAccel 应为 2.0（与原 15 点口径一致）
  const pts1 = [];
  let cum = 0;
  for (let i = 0; i < 31; i++) { cum += i < 16 ? 100 : 200; pts1.push({ time: `09${String(30 + i).padStart(2, '0')}`, price: 10, cumVol: cum }); }
  const s1 = minuteStats(pts1);
  ok(s1 && Math.abs(s1.volAccel - 2) < 1e-9, 'minuteStats 1分钟点：最近15分钟/前15分钟 = 2.0');

  // 5 分钟点：前 3 根每根 500、最近 3 根每根 1000 → 同样应为 2.0
  const pts5 = [];
  cum = 0;
  ['0935', '0940', '0945', '0950', '0955', '1000', '1005'].forEach((t, i) => { cum += i < 4 ? 500 : 1000; pts5.push({ time: t, price: 10, cumVol: cum }); });
  const s5 = minuteStats(pts5);
  ok(s5 && Math.abs(s5.volAccel - 2) < 1e-9, 'minuteStats 5分钟点：最近3根/前3根 = 2.0（同口径）');
}

console.log('[exit-trigger] 盘中出场触发与昨日信号可见性');
{
  const tGap = evaluateExitTrigger(10, { open: 10.25, high: 10.4, low: 10.1 });
  ok(tGap?.final && tGap.exit_price === 10.25 && tGap.exit_reason === '高开≥2%竞价卖', '高开触发 final，开盘价卖');
  const tStop = evaluateExitTrigger(10, { open: 10.05, high: 10.7, low: 9.65 });
  ok(tStop?.final && tStop.exit_price === 9.7 && tStop.exit_reason === '止损-3%', '同日双触按止损 final（保守口径）');
  const tTake = evaluateExitTrigger(10, { open: 10.05, high: 10.65, low: 9.9 });
  ok(tTake && !tTake.final && tTake.exit_price === 10.6, '止盈触发 provisional 待收盘确认');
  ok(evaluateExitTrigger(10, { open: 10.05, high: 10.3, low: 9.85 }) === null, '未触任何线不触发');
  ok(evaluateExitTrigger(10, { open: 0, high: 0, low: 0 }) === null, '无开盘价不触发');
  ok(exitRetPct(10, 9.7) === -3.15, '止损收益扣 0.15% 成本 = -3.15%');

  // 可见性 + 触发落账：昨日未结算信号跨日仍在 state；final 触发当场结算（demo 同走结算）；止盈只记事件
  const dirX = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3x-'));
  const ledX = new Ledger(dirX);
  const yday = weekdays(1)[0];
  const sigX = ledX.addSignal({ signal_date: yday, signal_time: '09:25', code: '600041', name: '触发甲', board: '主板', channel: 'auction', signal_price: 10, score: 70, reason: 't', demo: 1 });
  const sigY = ledX.addSignal({ signal_date: yday, signal_time: '14:45', code: '600042', name: '触发乙', board: '主板', channel: 'tail', signal_price: 20, score: 70, reason: 't', demo: 0 });
  const sigOld = ledX.addSignal({ signal_date: weekdays(2)[0], signal_time: '09:25', code: '600043', name: '旧结算', board: '主板', channel: 'auction', signal_price: 5, score: 70, reason: 't', demo: 0 });
  ledX.addSettlement(sigOld.id, { settle_date: yday, exit_price: 5.1, exit_reason: '次日收盘卖', ret_pct: 1.85 });
  ledX.cacheKlines('600041', [bar(yday, 10, 10, 10.1, 9.9, 10000)]);
  ledX.cacheKlines('600042', [bar(yday, 20, 20, 20.2, 19.8, 10000)]);
  const engX = new Engine(ledX, () => {});
  engX.mode = 'live'; engX.dataDate = today;
  const qt = `${today.replaceAll('-', '')}100000`;
  engX.quotes.set('600041', { code: '600041', price: 9.6, open: 9.9, high: 10.0, low: 9.6, volume: 5000, time: qt });
  engX.quotes.set('600042', { code: '600042', price: 21.4, open: 20.2, high: 21.4, low: 20.1, volume: 5000, time: qt }); // 开盘未达高开线、高点触止盈 → provisional
  const st0 = engX.state();
  ok(st0.signals.some((s) => s.id === sigX.id && s.pending), '昨日未结算信号跨日在 state 可见且 pending');
  ok(st0.pendingCount === 2, 'state.pendingCount 统计昨日待结算数');
  ok(!st0.signals.some((s) => s.id === sigOld.id), '昨日已结算信号不在首页 signals（转复盘历史）');
  await engX.checkExitTriggers();
  const st1 = engX.state();
  const x1 = st1.signals.find((s) => s.id === sigX.id);
  ok(x1?.settled && x1.exit_reason === '止损-3%' && x1.exit_price === 9.7, '止损 final 触发当场结算（demo 同走结算）');
  const y1 = st1.signals.find((s) => s.id === sigY.id);
  ok(y1 && !y1.settled && y1.exitTrigger?.exit_reason === '止盈+6%' && y1.exitTrigger.final === false, '止盈触发记事件待收盘确认，未提前结算');
  ok(ledX.listExitTriggers().length === 2, '触发事件落账 2 条');
  await engX.checkExitTriggers();
  ok(ledX.listExitTriggers().length === 2, '重复检查不重复记触发事件');
}

console.log('[board-cap] 主板资格 / 通道上限 / 期望分排序 / 暂停开关');
{
  ok(isMainBoard('600519') && isMainBoard('000001') && isMainBoard('002290') && isMainBoard('603200'), '主板 60/00 判定为真');
  ok(!isMainBoard('688802') && !isMainBoard('300984') && !isMainBoard('920819') && !isMainBoard('301001'), '科创/创业/北交所判定为假');
  const qBase = { price: 10, volume: 10000, prevClose: 10, name: '测试票', floatCapYi: 100 };
  ok(hardFilter({ ...qBase, code: '688802' }) === '非沪深主板', '硬过滤拒绝科创板');
  ok(hardFilter({ ...qBase, code: '300984' }) === '非沪深主板', '硬过滤拒绝创业板');
  ok(hardFilter({ ...qBase, code: '600763' }) === null, '硬过滤放行主板');

  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3c-'));
  const ledC = new Ledger(dirC);
  const engC = new Engine(ledC, () => {});
  ok(engC._emitSignal({ signal_date: today, signal_time: '11:00', code: '688765', name: '科创票', board: '科创板', channel: 'intraday', signal_price: 33, score: 90, reason: 't', demo: 0 }) === null, '_emitSignal 兜底拒绝非主板锁定');
  ok(ledC.listSignals({ date: today }).length === 0, '非主板信号未落账本');

  // B 期望分 v2：量能30+均价位置20+涨幅空间20+昨板15+市值15
  const bStrong = bExpectationScore({ pct: 3, volAccel: 3.5, vwapExtPct: 0.5, prevStatus: '涨停', floatCapYi: 80 });
  const bChase = bExpectationScore({ pct: 7.5, volAccel: 3.5, vwapExtPct: 7, prevStatus: null, floatCapYi: 400 });
  ok(bStrong > bChase + 30, `B 期望分：贴均价+昨涨停+空间大 >> 追尖顶（${bStrong} vs ${bChase}）`);
  ok(bExpectationScore({ pct: 2.5, volAccel: 1.8, vwapExtPct: 0, prevStatus: null, floatCapYi: 0 }) === 48, 'B 期望分基准值（量能0+均价20+空间15+昨板5+市值未知8=48）');
  const sel = selectByExpectation([
    { q: { code: '600001', amountWan: 5000 }, score: 80 },
    { q: { code: '600002', amountWan: 9000 }, score: 90 },
    { q: { code: '600003', amountWan: 7000 }, score: 90 },
    { q: { code: '600004', amountWan: 1000 }, score: 70 },
  ], 2);
  ok(sel.length === 2 && sel[0].q.code === '600002' && sel[1].q.code === '600003', '期望分排序取前 N（同分按成交额）');

  ledC.addSignal({ signal_date: today, signal_time: '11:04', code: '600763', name: '甲', board: '主板', channel: 'intraday', signal_price: 34, score: 86, reason: 't', demo: 0 });
  ledC.addSignal({ signal_date: today, signal_time: '11:06', code: '002980', name: '乙', board: '主板', channel: 'intraday', signal_price: 72, score: 86, reason: 't', demo: 0 });
  const rem = channelRemain(ledC, today, 'intraday', CHANNEL_CAPS.intraday);
  ok(rem.already === 2 && rem.remain === 1, 'B 通道日上限按累计扣减（3-2=1）');
  ok(CHANNEL_CAPS.intraday === 3 && CHANNEL_CAPS.tail === 3 && CHANNEL_CAPS.auction === 3, '通道上限 A3/B3/C3');

  ok(pausedChannels('intraday,tail').has('intraday') && pausedChannels('').size === 0 && pausedChannels(undefined).size === 0, '暂停开关解析 SP_PAUSED_CHANNELS');
  // 候选队列收敛：最多 5 只；盘中达上限时不展示（触发也不会转信号）
  const dirCand = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3cand-'));
  const engCand = new Engine(new Ledger(dirCand), () => {});
  engCand.mode = 'live'; engCand.dataDate = '2026-12-07';
  engCand.quotes = new Map(Array.from({ length: 8 }, (_, i) => {
    const code = `60000${i}`;
    return [code, { code, name: `测试股${i}`, price: 10.24, prevClose: 10, pct: 2.4, high: 10.24, volume: 1000, amountWan: 5000 - i * 100, floatCapYi: 80, turnoverPct: 2 }];
  }));
  engCand.bScan = null;
  engCand.buildCandidates();
  ok(engCand.candidates.length === 5, `候选队列上限 5 只（实得 ${engCand.candidates.length}）`);
  engCand.bScan = { paused: false, gate: false, cap: 3, emittedToday: 3 };
  engCand.buildCandidates();
  ok(engCand.candidates.length === 0, '盘中达上限时候选不展示');
  // 旧公式展示分重算：禾元生物案例（旧分100，现行公式应大幅下调）
  const oldB = { channel: 'intraday', signal_time: '11:04', signal_price: 33.03, score: 100, created_at: '2026-12-07T03:04:00.000Z', reason: '涨幅11.928% 突破日内高点 · 15分钟量能3.8倍 · 站上分时均价' };
  // 构造分时点：VWAP≈30.84 → 偏离 +7.1%
  const pts = [{ time: '0930', price: 30.0, cumVol: 100 }, { time: '1030', price: 31.0, cumVol: 300 }, { time: '1104', price: 33.03, cumVol: 400 }];
  const sc = recomputeDisplayScore(oldB, { points: pts, prevStatus: null, floatCapYi: 84.8 });
  ok(scoreFormulaOf(oldB) === 'v1' && sc != null && sc < 55, `旧公式信号按现行公式重算（旧分100 → ${sc}）`);
  ok(recomputeDisplayScore({ ...oldB, created_at: '2026-12-07T05:00:00.000Z' }, {}) === 100, 'v2 信号展示分=账本分');
  // B 入场闸门（2026-12-09 拍板）：①均价偏离>3% ②高点>30分钟且未刷新日高 早盘窗口<30分钟
  ok(bGateBlock({ vwapExtPct: 7.1, highAgeMin: 4, price: 33.03, high: 33.11, coverageMin: 94 }) === 'vwapCap', '闸门①：禾元偏离+7.1% 被拦');
  ok(bGateBlock({ vwapExtPct: 1.25, highAgeMin: 59, price: 37.56, high: 37.82, coverageMin: 94 }) === 'staleHigh', '闸门②折中：禾盛贴旧高被拦');
  ok(bGateBlock({ vwapExtPct: 1.25, highAgeMin: 59, price: 37.90, high: 37.82, coverageMin: 94 }) === null, '闸门②：正在刷新日高不拦');
  ok(bGateBlock({ vwapExtPct: 0.5, highAgeMin: 3, price: 10.5, high: 10.5, coverageMin: 11 }) === 'earlyWindow', '早盘窗口未满不评估');
  ok(bGateBlock({ vwapExtPct: 2.9, highAgeMin: 10, price: 10.5, high: 10.5, coverageMin: 60 }) === null, '闸门内正常放行');
  const agePts = [{ time: '0930', price: 10, cumVol: 1 }, { time: '1005', price: 10.8, cumVol: 2 }, { time: '1104', price: 10.7, cumVol: 3 }];
  ok(highAgeMinutes(agePts, '11:04') === 59, '高点年龄：10:05 高点距 11:04 为 59 分钟');
  // 两段确认（2026-12-10 拍板）：守住触发价才锁定
  ok(confirmDecision({ price: 19.6, triggerPrice: 19.48, windowLow: 19.33 }) === 'confirm', '确认：东瑞守住触发价');
  ok(confirmDecision({ price: 5.12, triggerPrice: 5.13, windowLow: 5.11 }) === 'discard', '确认：哈药确认价低于触发价放弃');
  ok(confirmDecision({ price: 5.2, triggerPrice: 5.13, windowLow: 5.05 }) === 'discard', '确认：期间跌破99%放弃');
  ok(confirmDecision({ price: null, triggerPrice: 5.13, windowLow: 5.11 }) === 'wait', '确认：无数据等待');
  // 强势/封板路径（2026-12-11）：冲板不等横盘
  ok(fastPathDecision({ pct: 8.8, volAccel: 4.1, price: 18.3, high: 18.34, vwapExtPct: 6.4, sealed: false }) === 'fast', '强势：横店10:20冲板立即确认');
  ok(fastPathDecision({ pct: 10.02, volAccel: 1.2, price: 18.55, high: 18.55, vwapExtPct: 7.8, sealed: true }) === 'seal', '强势：封板确认');
  ok(fastPathDecision({ pct: 8.8, volAccel: 1.5, price: 18.3, high: 18.34, vwapExtPct: 6.4, sealed: false }) === null, '强势：量能不足不直锁');
  ok(fastPathDecision({ pct: 6.0, volAccel: 3.0, price: 10.5, high: 10.5, vwapExtPct: 2.0, sealed: false }) === null, '强势：未到临板走横盘确认');
  // 板块龙头：最先启动 + 涨势最猛 + 板块共振
  const secMap = { '603103': '影视院线', '002905': '影视院线', '300251': '影视院线', '002739': '影视院线' };
  const secQuotes = [
    { code: '603103', name: '横店影视', price: 17.8, pct: 5.6, prevClose: 16.86, volume: 1 },
    { code: '002905', name: '金逸影视', price: 8.5, pct: 3.4, prevClose: 8.22, volume: 1 },
    { code: '300251', name: '光线传媒', price: 10, pct: 3.1, prevClose: 9.7, volume: 1 },
    { code: '002739', name: '万达电影', price: 12, pct: 1.2, prevClose: 11.86, volume: 1 },
  ];
  const secSt = sectorStatsOf(secQuotes, secMap).get('影视院线');
  ok(secSt.leaderCode === '603103' && secSt.up3 === 3, '龙头：板块统计（涨幅第一+3只涨超3%）');
  ok(isSectorLeader(secQuotes[0], secSt, 43, 43) === true, '龙头：首波启动判定为龙头');
  ok(isSectorLeader(secQuotes[0], secSt, 70, 43) === false, '龙头：晚启动27分钟不是首波');
  ok(isSectorLeader(secQuotes[1], secSt, 43, 43) === false, '龙头：跟风股不是龙头');
  ok(channelCaps({}).intraday === 3 && channelCaps({ SP_CAP_INTRADAY: '2' }).intraday === 2 && channelCaps({ SP_CAP_TAIL: '0' }).tail === 0 && channelCaps({ SP_CAP_AUCTION: 'x' }).auction === 3, '通道上限可配置 SP_CAP_*（非法值回退默认）');

  const outCap = engC._finishBScan({ time: '13:05', gate: false, windowOpen: true, paused: false, cap: 3, emittedToday: 3, qualified: 0, preCount: 30, minuteOk: 30, minuteFail: 0, statsNull: 0, emitted: 0, volAccelTop: [{ code: '600001', name: 'x', pct: 3, volAccel: 2.5, vwapOk: true }], note: '' });
  ok(outCap.note.includes('已达上限3只'), 'bScan 结论区分「已达上限」与量能未达');
  const outPause = engC._finishBScan({ time: '13:05', gate: false, windowOpen: true, paused: true, cap: 3, emittedToday: 0, qualified: 0, preCount: 0, minuteOk: 0, minuteFail: 0, statsNull: 0, emitted: 0, volAccelTop: [], note: '' });
  ok(outPause.note.includes('已暂停'), 'bScan 结论区分「通道暂停」');
}

// ── 2026-12-07 收盘核查四项修复断言 ──
console.log('[unit] intradayBreach 当日触线（展示提示，不改结算口径）');
ok(intradayBreach(10, { open: 10, high: 10.7, low: 9.65 }) === 'stop', '双触按止损优先');
ok(intradayBreach(10, { open: 10, high: 10.65, low: 9.9 }) === 'take', '只触 +6% 为 take');
ok(intradayBreach(10, { open: 10, high: 10.3, low: 9.85 }) === null, '未触线为 null');
ok(intradayBreach(10, null) === null && intradayBreach(10, { high: 0, low: 0 }) === null, '无行情不触线');

console.log('[unit] ladderStale 梯队判旧（日历口径）');
const NOWMS = Date.parse('2026-12-08T10:00:00');
ok(ladderStale('2026-12-04', '2026-12-07', '2026-12-08', 0, NOWMS) === true, '周二缺周一K → 过旧补拉');
ok(ladderStale('2026-12-04', '2026-12-04', '2026-12-07', 0, NOWMS) === false, '周一历史到周五 → 完整不拉');
ok(ladderStale('2026-12-07', '2026-12-07', '2026-12-08', 0, NOWMS) === false, '历史覆盖前一交易日 → 不拉');
ok(ladderStale('2026-12-04', '2026-12-07', '2026-12-08', NOWMS - 60_000, NOWMS) === false, '10 分钟成功节流内不重拉');
ok(ladderStale('2026-12-04', null, '2026-12-08', 0, NOWMS) === true, '无日历退回自然日差>=4');
ok(ladderStale(null, '2026-12-07', '2026-12-08', 0, NOWMS) === true, '无缓存必拉');

console.log('[unit] state.breach 透出 + scanReplay 实盘日防 demo 污染');
{
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-test3breach-'));
  const ledB = new Ledger(dirB);
  const engB = new Engine(ledB, () => {});
  engB.dataDate = '2026-12-07'; engB.mode = 'live';
  ledB.addSignal({ signal_date: '2026-12-07', signal_time: '11:04', code: '600010', name: '触线股', board: '主板', channel: 'intraday', signal_price: 33.03, score: 50, reason: 't', demo: 0 });
  engB.quotes.set('600010', { code: '600010', price: 30.85, open: 30.01, high: 33.11, low: 29.77 });
  const stB = engB.state();
  const sigB = stB.signals.find((s) => s.code === '600010');
  ok(sigB && sigB.breach === 'stop' && sigB.stopPrice === 32.04, '当日跌破 -3% 线 state.breach=stop');
  ok('cScan' in stB, 'state 透出 cScan 字段');
  // 锁前低点不误报：全天 low 在止损线下，但现价与锁后极值都在止损线上 → 不触线
  ledB.addSignal({ signal_date: '2026-12-07', signal_time: '11:04', code: '600012', name: '锁前低点股', board: '主板', channel: 'intraday', signal_price: 10, score: 50, reason: 't', demo: 0 });
  engB.quotes.set('600012', { code: '600012', price: 10.2, open: 9.6, high: 10.3, low: 9.5 });
  engB._observeSignalPrices();
  const sigC = engB.state().signals.find((s) => s.code === '600012');
  ok(sigC && sigC.breach === null, '锁前全天低点不误报触线');
  // 锁后真跌破：现价跌到止损线下并被极值跟踪 → 触线（其后收回也保持触线标记）
  engB.quotes.set('600012', { code: '600012', price: 9.65, open: 9.6, high: 10.3, low: 9.5 });
  engB._observeSignalPrices();
  engB.quotes.set('600012', { code: '600012', price: 10.1, open: 9.6, high: 10.3, low: 9.5 });
  const sigD = engB.state().signals.find((s) => s.code === '600012');
  ok(sigD && sigD.breach === 'stop', '锁后跌破止损线触线（收回后仍标记）');

  // scanReplay 守卫：构造本可发 B/C demo 的回放池，但当日已有实盘信号 → 不得追加 demo
  const datesR = weekdaysIncl(30, '2026-12-07');
  const rowsR = datesR.map((d, i) => (i === datesR.length - 1
    ? bar(d, 10.2, 10.4, 10.45, 10.1, 20000)
    : bar(d, 10, 10, 10.1, 9.9, 10000)));
  const pctR = (rowsR[29].close / rowsR[28].close - 1) * 100;
  const vol5R = rowsR.slice(23, 28).reduce((a, x) => a + x.volume, 0) / 5;
  ok(pctR >= 2.5 && pctR <= 8 && rowsR[29].close >= rowsR[29].high * 0.99 && rowsR[29].volume >= vol5R * 1.8,
    '守卫测试构造有效（回放 B 条件成立）');
  // 600010 另缓存次日K：守卫路径的 runSettlements 有 T+1 数据可结算，不触发联网拉取（test3 离线口径）
  ledB.cacheKlines('600010', [...rowsR, bar('2026-12-08', 10.4, 10.5, 10.6, 10.3, 15000)]);
  ledB.cacheKlines('600011', [bar('2026-12-07', 10, 10.2, 10.3, 9.9, 10000), bar('2026-12-08', 10.2, 10.3, 10.4, 10.1, 10000)]);
  ledB.cacheKlines('600012', [bar('2026-12-07', 9.6, 10.1, 10.3, 9.5, 10000), bar('2026-12-08', 10.1, 10.2, 10.3, 10.0, 10000)]);
  ledB.addSignal({ signal_date: '2026-12-07', signal_time: '11:00', code: '600011', name: '实盘股', board: '主板', channel: 'intraday', signal_price: 10.2, score: 50, reason: 't', demo: 0 });
  engB.quotes.set('600010', { code: '600010', name: '触线股', price: 10.4, prevClose: 10, pct: 4, high: 10.45, low: 10.1, open: 10.2, volume: 20000, amountWan: 2000, floatCapYi: 80, turnoverPct: 2 });
  await engB.scanReplay();
  const demos = ledB.listSignals({ date: '2026-12-07' }).filter((s) => s.demo);
  ok(demos.length === 0, '实盘日 scanReplay 不追加 demo 信号');

  // 展示分持久化：v1 竞价信号重算后落账，重启（新 Engine）回读；未重算的 v1 实盘信号不回潮旧分
  const rawIns = ledB.db.prepare(`INSERT INTO signals
    (signal_date, signal_time, code, name, board, channel, signal_price, score, reason, demo, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const aucId = Number(rawIns.run('2026-12-07', '09:25', '600013', '竞价旧分股', '主板', 'auction', 14.4, 88,
    '昨涨停 + 竞价高开1.6% 量比(估算)2.6', 0, '2026-12-07T01:25:00.000Z').lastInsertRowid);
  engB.quotes.set('600013', { code: '600013', price: 14.55, floatCapYi: 80 });
  await engB.refreshDisplayScores();
  ok(engB._displayScores.get(aucId) === 86, `v1 竞价信号展示分重算（88 → ${engB._displayScores.get(aucId)}）`);
  ok(ledB.listDisplayScores().some((d) => d.signal_id === aucId && d.score === 86), '展示分重算落账持久化');
  const engB2 = new Engine(ledB, () => {});
  ok(engB2._displayScores.get(aucId) === 86, '重启后回读已落账展示分');
  const intraId = Number(rawIns.run('2026-12-07', '11:04', '600014', '盘中旧分股', '主板', 'intraday', 33.03, 100,
    '涨幅11.928% 突破日内高点 · 15分钟量能3.8倍 · 站上分时均价', 0, '2026-12-07T03:04:00.000Z').lastInsertRowid);
  engB2.dataDate = '2026-12-07';
  engB2.quotes.set('600014', { code: '600014', price: 30.85, open: 30.01, high: 33.11, low: 29.77 });
  const sigE = engB2.state().signals.find((s) => s.id === intraId);
  ok(sigE && sigE.scoreCurrent === null && sigE.scoreFormula === 'v1', '未重算的 v1 实盘信号展示分=null（不回潮旧分）');
}

console.log(fails ? `\n${fails} FAILURES` : '\nALL TEST3 PASSED');
process.exit(fails ? 1 : 0);
