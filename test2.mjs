// SPEC2 验收：node test2.mjs —— UI 服务端直出 + 回放控制台只读接口
// 注：按用户 2026-12-05 明确要求，股票详情抽屉 / /api/stock 已取消，本文件反向断言其不存在。
import assert from 'node:assert';
import { spawn } from 'node:child_process';

let passed = 0;
const ok = (name) => { passed++; console.log('  ok', name); };

const PORT = 8898;
const base = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, ['server.js'], {
  cwd: new URL('.', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });

async function waitReady(timeoutMs = 420000) {
  const t0 = Date.now();
  let last = null;
  for (;;) {
    try {
      const h = await (await fetch(base + '/api/health')).json();
      const st = await (await fetch(base + '/api/state')).json();
      last = st;
      // dataDate 在 refreshSnapshot 中途就会被设置，须等信号落账（其后 buildCandidates 同步完成）才算真就绪
      if (h.ok && st.dataDate && st.signals && st.signals.length > 0) return st;
    } catch { /* not up yet */ }
    if (Date.now() - t0 > timeoutMs) {
      if (last?.dataDate) return last; // 兜底：已有日期数据则继续（个别日期可能真无信号）
      throw new Error('server ready timeout. log: ' + serverLog.slice(-800));
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

try {
  console.log('[integration] 启动 server.js（SPEC2）');
  const state = await waitReady();
  ok(`/api/state 就绪 dataDate=${state.dataDate} mode=${state.mode}`);
  assert.ok(Array.isArray(state.indices), 'state 含顶栏指数数组');
  assert.ok(Array.isArray(state.preAuction), '/api/state 透传 preAuction 数组');
  ok(`/api/state 透传 preAuction（${state.preAuction.length} 只）`);

  // ── 首页服务端直出 ──
  const homeRes = await fetch(base + '/');
  assert.equal(homeRes.status, 200);
  const html = await homeRes.text();
  const bytes = Buffer.byteLength(html);
  assert.ok(bytes > 4096, `首页 >4KB（实际 ${bytes}）`);
  assert.ok(html.includes('<script id="boot" type="application/json">'), '含 boot 内嵌脚本');
  const bootJson = html.split('<script id="boot" type="application/json">')[1].split('</script>')[0];
  const boot = JSON.parse(bootJson.replaceAll('\\u003c', '<'));
  assert.ok(Array.isArray(boot.signals) && Array.isArray(boot.candidates) && Array.isArray(boot.ladder), 'boot 含 signals/candidates/ladder');
  assert.ok(boot.sentiment && typeof boot.sentiment.limitUp === 'number', 'boot 含情绪数据（禁用 JS 也能看到内容）');
  assert.ok(html.includes('skel'), '含骨架行占位');
  assert.ok(html.includes('/replay.html'), '顶栏含回放入口');
  assert.ok(!html.includes('/api/stock'), '首页不引用已取消的详情接口');
  ok(`首页服务端直出：${bytes} bytes，boot 可解析，含骨架与回放入口`);

  // ── 盘前预选区块（前端渲染） ──
  assert.ok(html.includes('id="preAuctionPanel"'), '首页含盘前预选区块容器 #preAuctionPanel');
  assert.ok(html.includes('id="preAuction"'), '首页含盘前预选内容容器 #preAuction');
  assert.ok(html.includes('盘前预选（09:25 竞价确认后锁定）'), '含盘前预选区块标题');
  assert.ok(Array.isArray(boot.preAuction), 'boot 数据含 preAuction 字段（数组）');
  const appJs = await (await fetch(base + '/app.js?v=4')).text();
  assert.ok(appJs.includes('renderPreAuction') && appJs.includes('prevStatus'), 'app.js 含预选渲染逻辑');
  ok('盘前预选：区块容器/boot 字段/app.js 渲染逻辑齐备');

  // ── 样式为现代浅色终端 ──
  const css = await (await fetch(base + '/style.css?v=3')).text();
  assert.ok(css.includes('#f2f4f7') && css.includes('#eef4fb') && css.includes('border-radius: 8px'), '浅色终端配色/圆角面板/悬停浅蓝齐备');
  ok('style.css 现代浅色终端标记齐备');

  // ── 回放页与控件 ──
  const rp = await (await fetch(base + '/replay.html')).text();
  for (const id of ['rpDate', 'rpPlay', 'rpSpeed', 'rpTimeline', 'rpClock', 'rpSignals', 'rpCandidates', 'rpLadder']) {
    assert.ok(rp.includes(`id="${id}"`), `replay.html 缺控件 #${id}`);
  }
  ok('replay.html 存在且播放控件 id 齐全（日期/播放/倍速/时间轴/时钟）');

  // ── 回放日期接口 ──
  const datesRes = await (await fetch(base + '/api/replay/dates')).json();
  assert.ok(Array.isArray(datesRes.dates) && datesRes.dates.length >= 1 && datesRes.dates.length <= 20, '最近 20 个交易日');
  assert.ok(datesRes.dates.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)), '日期格式正确');
  ok(`/api/replay/dates 返回 ${datesRes.dates.length} 个交易日（最新 ${datesRes.dates[0]}）`);
  const latest = datesRes.dates[0];

  // ── 日期校验 ──
  assert.equal((await fetch(base + '/api/replay?date=abc')).status, 400);
  assert.equal((await fetch(base + '/api/replay?date=2999-01-01')).status, 400);
  assert.equal((await fetch(base + '/api/replay?date=2020-01-04')).status, 400, '周六应被拒'); // 2020-01-04 是周六且不在日历内
  ok('日期校验：格式错误/未来日期/非交易日均返回 400');

  // ── GET 只读：调用回放接口前后账本信号数不变 ──
  // 口径（2026-12-07 修正）：交易时段内引擎会并发发出当日正式信号，信号总数不是稳定的
  // 只读判据（实测回放调用期间 B 通道新发 2 只，总数 2→4，误报回放改账本）。
  // 回放接口只许读历史日数据，故判据改为：历史日（latest）信号数与演示信号数不变——
  // 实盘引擎只写当日 demo=0 信号，写不了这两类；回放若偷写账本仍会被抓住。
  const sigCountFor = async (d) => (await (await fetch(base + `/api/signals?date=${d}`)).json()).items.length;
  const demoCount = async () => (await (await fetch(base + '/api/signals')).json()).items.filter((s) => s.demo).length;
  const sigBefore = await sigCountFor(latest);
  const demoBefore = await demoCount();

  // ── /api/replay 结构（引擎 init 中途 dataDate/信号先就绪、候选最后才建完，轮询等真就绪） ──
  let day = null;
  for (let i = 0; i < 50; i++) {
    day = await (await fetch(base + `/api/replay?date=${latest}`)).json();
    if (day.candidates && day.candidates.length > 0) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  assert.equal(day.date, latest);
  assert.ok(day.sentiment && typeof day.sentiment.limitUp === 'number', '含情绪');
  assert.ok(Array.isArray(day.ladder) && Array.isArray(day.candidates) && Array.isArray(day.signals), '含梯队/候选/信号数组');
  for (const s of day.signals) assert.ok(/^\d{2}:\d{2}$/.test(s.signal_time), '信号含 signal_time');
  assert.ok(day.candidates.length <= 20, '候选 ≤20');
  ok(`/api/replay?date=${latest} 结构完整（梯队 ${day.ladder.length} 组 / 候选 ${day.candidates.length} 只 / 信号 ${day.signals.length} 条）`);

  // ── /api/replay/minutes ──
  const codes = [...new Set([...day.signals.map((s) => s.code), ...day.candidates.map((c) => c.code), '600519'])].slice(0, 40);
  const mj = await (await fetch(base + `/api/replay/minutes?date=${latest}&codes=${codes.join(',')}`)).json();
  assert.equal(mj.date, latest);
  assert.equal(typeof mj.degraded, 'boolean');
  assert.ok(mj.items.length === codes.length, '每只代码都有返回项');
  for (const it of mj.items) {
    assert.ok(Array.isArray(it.points) && it.points.length >= 2, `${it.code} 分时点 ≥2`);
    assert.equal(typeof it.degraded, 'boolean');
    assert.ok(it.points.every((p) => /^\d{4}$/.test(p.time) && Number.isFinite(p.price)), '分时点结构正确');
  }
  assert.equal((await fetch(base + `/api/replay/minutes?date=${latest}&codes=ABC`)).status, 400);
  ok(`/api/replay/minutes 返回 ${mj.items.length} 只（degraded=${mj.degraded}，已按口径标注）且非法代码返回 400`);

  const sigAfter = await sigCountFor(latest);
  assert.equal(sigBefore, sigAfter, '回放接口不得改变账本（历史日信号数）');
  assert.equal(demoBefore, await demoCount(), '回放接口不得新增演示信号');
  ok(`GET 只读：回放接口调用前后历史日信号数不变（${sigBefore}），演示信号数不变（${demoBefore}）`);

  // ── 已取消的详情接口必须不存在 ──
  assert.equal((await fetch(base + '/api/stock/600519')).status, 404);
  ok('/api/stock 不存在（详情功能按用户要求取消）');

  // ── 复盘页「回放这一天」 ──
  const review = await (await fetch(base + '/review.html')).text();
  assert.ok(review.includes('/replay.html?date='), '复盘页含回放这一天链接模板');
  ok('复盘页每行「回放这一天」链接就位');
} finally {
  child.kill('SIGTERM');
}
console.log(`\nALL SPEC2 TESTS PASSED (${passed} assertions groups)`);
