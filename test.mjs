// 自检：node test.mjs —— 单元断言 + 启动服务集成断言
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { boardOf, limitPctOf, limitUpPrice, intradayRange } from './lib/board.js';
import { computeExit } from './lib/settle.js';
import { Ledger } from './lib/ledger.js';

let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log('  ok', name); };

console.log('[unit] 板块分类');
ok('600519 主板 10%', () => { assert.equal(boardOf('600519').key, 'main'); assert.equal(limitPctOf('600519'), 10); });
ok('000001 主板 10%', () => { assert.equal(boardOf('000001').key, 'main'); assert.equal(limitPctOf('000001'), 10); });
ok('300750 创业板 20%', () => { assert.equal(boardOf('300750').key, 'gem'); assert.equal(limitPctOf('300750'), 20); });
ok('688981 科创板 20%', () => { assert.equal(boardOf('688981').key, 'star'); assert.equal(limitPctOf('688981'), 20); });
ok('920000 北交所 30%', () => { assert.equal(boardOf('920000').key, 'bse'); assert.equal(limitPctOf('920000'), 30); });
ok('830799 北交所 30%', () => { assert.equal(boardOf('830799').key, 'bse'); assert.equal(limitPctOf('830799'), 30); });
ok('主板 ST 5%', () => { assert.equal(limitPctOf('600000', '*ST某某'), 5); });
ok('创业板 ST 仍 20%', () => { assert.equal(limitPctOf('300001', 'ST某某'), 20); });

console.log('[unit] 涨停价');
ok('主板 10.00 -> 11.00', () => assert.equal(limitUpPrice(10, '600519'), 11));
ok('创业 10.00 -> 12.00', () => assert.equal(limitUpPrice(10, '300750'), 12));
ok('科创 20.00 -> 24.00', () => assert.equal(limitUpPrice(20, '688981'), 24));
ok('北交 10.00 -> 13.00', () => assert.equal(limitUpPrice(10, '920000'), 13));
ok('盘中区间按板缩放', () => { assert.deepEqual(intradayRange('600519'), { min: 2.5, max: 8 }); assert.deepEqual(intradayRange('300750'), { min: 5, max: 16 }); assert.deepEqual(intradayRange('920000'), { min: 7.5, max: 24 }); });

console.log('[unit] 出场结算口径');
ok('同日先触止损又触止盈 -> 按止损计', () => {
  const r = computeExit(10, { open: 10.1, high: 10.8, low: 9.6, close: 10.5 });
  assert.equal(r.exit_reason, '止损-3%'); assert.equal(r.exit_price, 9.7);
});
ok('高开>=2% -> 开盘价卖', () => {
  const r = computeExit(10, { open: 10.3, high: 10.4, low: 10.1, close: 10.2 });
  assert.equal(r.exit_reason, '高开≥2%竞价卖'); assert.equal(r.exit_price, 10.3);
});
ok('只触止盈 -> +6% 卖', () => {
  const r = computeExit(10, { open: 10.0, high: 10.7, low: 9.9, close: 10.4 });
  assert.equal(r.exit_reason, '止盈+6%'); assert.equal(r.exit_price, 10.6);
});
ok('无触发 -> 收盘卖且扣0.15%成本', () => {
  const r = computeExit(10, { open: 10.0, high: 10.3, low: 9.9, close: 10.2 });
  assert.equal(r.exit_reason, '次日收盘卖'); assert.equal(r.ret_pct, +(((10.2 / 10 - 1) - 0.0015) * 100).toFixed(2));
});

console.log('[unit] 账本 append-only');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spv2-'));
const led = new Ledger(tmp);
const sig = led.addSignal({ signal_date: '2026-12-04', signal_time: '09:25', code: '600519', name: '贵州茅台', board: '主板', channel: 'auction', signal_price: 1500, score: 80, reason: 'test', demo: 1 });
ok('信号写入成功', () => assert.ok(sig && sig.id >= 1));
ok('同日同票同通道重复信号被拒', () => assert.equal(led.addSignal({ signal_date: '2026-12-04', signal_time: '09:25', code: '600519', name: '贵州茅台', board: '主板', channel: 'auction', signal_price: 1501, score: 81, reason: 'dup', demo: 1 }), null));
ok('Ledger 无 delete/remove/update 方法', () => {
  for (const m of ['deleteSignal', 'removeSignal', 'updateSignal', 'delete', 'remove', 'clear']) assert.equal(typeof led[m], 'undefined', m);
});
ok('数据库层 UPDATE signals 被触发器拒绝', () => {
  assert.throws(() => led.db.prepare("UPDATE signals SET signal_price = 1 WHERE id = ?").run(sig.id), /immutable/);
});
ok('数据库层 DELETE signals 被触发器拒绝', () => {
  assert.throws(() => led.db.prepare('DELETE FROM signals WHERE id = ?').run(sig.id), /immutable/);
});
ok('结算只能追加且信号本体不变', () => {
  const st = led.addSettlement(sig.id, { settle_date: '2026-12-07', exit_price: 1455, exit_reason: '止损-3%', ret_pct: -3.15 });
  assert.ok(st);
  const rows = led.listSignals({ date: '2026-12-04' });
  assert.equal(rows[0].signal_price, 1500); assert.equal(rows[0].settled, true);
});
ok('JSONL 双写存在', () => {
  const lines = fs.readFileSync(path.join(tmp, 'signals.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2); // 1 signal + 1 settle
});
led.db.close();

// ── 集成：真实启动服务 ──
console.log('[integration] 启动 server.js 实测');
const PORT = 8899;
const child = spawn(process.execPath, ['server.js'], {
  cwd: new URL('.', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });
const base = `http://127.0.0.1:${PORT}`;
async function waitHealth(timeoutMs = 420000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/health'); if (r.ok) return await r.json(); } catch { /* not up yet */ }
    if (Date.now() - t0 > timeoutMs) throw new Error('server start timeout. log: ' + serverLog.slice(-800));
    await new Promise((r) => setTimeout(r, 3000));
  }
}
try {
  const health = await waitHealth();
  passed++; console.log('  ok /api/health', JSON.stringify(health));

  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  const html = await home.text();
  // SPEC2 起首屏改为服务端直出（boot 内嵌 state），原「<15KB 且走 SSE」断言已被 SPEC2 取代
  assert.ok(html.includes('今日信号') && html.includes('id="boot"'), '首页含信号表与内嵌 boot 数据');
  passed++; console.log(`  ok 首页 200 (${html.length} bytes, SPEC2 服务端直出)`);

  const head = await fetch(base + '/', { method: 'HEAD' });
  assert.equal(head.status, 200); passed++; console.log('  ok HEAD 200');

  const css = await fetch(base + '/style.css?v=2');
  assert.match(css.headers.get('cache-control') || '', /immutable/);
  assert.ok(css.headers.get('strict-transport-security'));
  assert.equal(css.headers.get('x-content-type-options'), 'nosniff');
  passed++; console.log('  ok 静态资源 immutable + 安全头');

  // 等引擎完成首次回放扫描（信号落账）
  let before = 0;
  let beforeIds = new Set();
  let demoBefore = 0;
  for (let i = 0; i < 100 && before === 0; i++) {
    const items = (await (await fetch(base + '/api/signals')).json()).items;
    before = items.length;
    beforeIds = new Set(items.map((s) => s.id));
    demoBefore = items.filter((s) => s.demo).length;
    if (!before) await new Promise((r) => setTimeout(r, 3000));
  }
  await fetch(base + '/api/state'); await fetch(base + '/api/review'); await fetch(base + '/api/signals');
  const del = await fetch(base + '/api/signals', { method: 'DELETE' });
  assert.equal(del.status, 405);
  // 交易时段内引擎可能并发发出当日正式信号，总数不是稳定的只读判据（见 test2 同口径修正）：
  // GET/DELETE 不得删改已有信号、不得新增演示信号；并发新增的只能是当日 demo=0 正式信号。
  const afterItems = (await (await fetch(base + '/api/signals')).json()).items;
  assert.ok([...beforeIds].every((id) => afterItems.some((s) => s.id === id)), '已有信号不得被 GET/DELETE 删除');
  assert.equal(afterItems.filter((s) => s.demo).length, demoBefore, 'GET 不得新增演示信号');
  passed++; console.log(`  ok GET 不改状态 & DELETE 返回 405（原有 ${before} 条信号全保留，演示信号数不变）`);

  assert.ok(before > 0, '账本应有回放演示信号');
  passed++; console.log(`  ok /api/signals 返回账本数据 ${before} 条`);

  // SSE 快照事件
  const ctrl = new AbortController();
  const sseRes = await fetch(base + '/api/stream', { signal: ctrl.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  let buf = '';
  const deadline = Date.now() + 20000;
  while (!buf.includes('event: snapshot') && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
  }
  ctrl.abort();
  assert.ok(buf.includes('event: snapshot') && buf.includes('"signals"'), 'SSE snapshot 含 signals');
  passed++; console.log('  ok SSE 收到 snapshot 事件（含信号数据）');
} finally {
  child.kill('SIGTERM');
}
console.log(`\nALL TESTS PASSED (${passed} assertions groups)`);
