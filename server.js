// StockPredictor V2 — Node 24 零依赖服务
// 铁律：所有 GET 接口只读、绝不改状态；改状态只有 POST /api/scan 且必须带 env SCAN_TOKEN。
// 规格说明2：首页服务端直出（boot 内嵌当前 state）、回放只读接口 /api/replay*、三大指数顶栏。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger } from './lib/ledger.js';
import { Engine } from './lib/engine.js';
import { runSettlements } from './lib/settle.js';
import { getIndices } from './lib/quotes.js';
import { getTradingDates, buildReplayDay, getReplayMinutes } from './lib/replay.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const PORT = process.env.PORT || 8850;
const SCAN_TOKEN = process.env.SCAN_TOKEN || '';

const ledger = new Ledger(DATA_DIR);

// ── SSE 广播 ──
const clients = new Set();
function emit(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) { try { res.write(msg); } catch { clients.delete(res); } }
}

const engine = new Engine(ledger, emit);

// ── 指数缓存（15s）+ 交易日历缓存（1h），均为只读外部数据 ──
let idxCache = { at: 0, data: [] };
async function indices() {
  if (Date.now() - idxCache.at < 15000) return idxCache.data;
  try { idxCache = { at: Date.now(), data: await getIndices() }; } catch { /* 保留旧值 */ }
  return idxCache.data;
}
let datesCache = { at: 0, data: [] };
async function tradingDates() {
  if (Date.now() - datesCache.at < 3600_000 && datesCache.data.length) return datesCache.data;
  try { datesCache = { at: Date.now(), data: await getTradingDates(ledger, 60) }; } catch { /* 保留旧值 */ }
  return datesCache.data;
}

/** state + 顶栏指数（boot / /api/state / SSE 快照共用） */
async function augmentedState() {
  const st = engine.state();
  st.indices = await indices();
  return st;
}

const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "frame-ancestors 'self'",
  'X-Frame-Options': 'SAMEORIGIN',
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length, ...SECURITY_HEADERS, ...extra });
  res.end(buf);
}
const sendJSON = (res, code, obj, extra) => send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8', extra);

function serveStatic(req, res, urlPath, headOnly) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.join(PUB, rel);
  if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  const ext = path.extname(file);
  const versioned = req.url.includes('?v=');
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    // 带 ?v= 版本戳的静态资源：一年 immutable；HTML 永不缓存
    'Cache-Control': ext !== '.html' && versioned ? 'public, max-age=31536000, immutable'
      : (ext === '.html' ? 'no-store' : 'public, max-age=3600'),
    ...SECURITY_HEADERS,
  };
  const body = fs.readFileSync(file);
  res.writeHead(200, { ...headers, 'Content-Length': body.length });
  res.end(headOnly ? undefined : body);
  return true;
}

/** 首页服务端直出：把当前 state（去掉高频 quotes 数组）内嵌为 boot JSON，首屏不等 SSE */
async function serveIndex(req, res, headOnly) {
  const file = path.join(PUB, 'index.html');
  if (!fs.existsSync(file)) return false;
  let html = fs.readFileSync(file, 'utf8');
  const st = await augmentedState();
  const boot = { ...st, quotes: undefined };
  const json = JSON.stringify(boot).replace(/</g, '\\u003c');
  html = html.replace('<!--BOOT-->', `<script id="boot" type="application/json">${json}</script>`);
  const buf = Buffer.from(html);
  res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store', 'Content-Length': buf.length, ...SECURITY_HEADERS });
  res.end(headOnly ? undefined : buf);
  return true;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
async function validateReplayDate(res, date) {
  if (!DATE_RE.test(date || '') || Number.isNaN(Date.parse(date))) { sendJSON(res, 400, { error: 'date 格式须为 YYYY-MM-DD' }); return null; }
  const today = new Date().toLocaleDateString('sv-SE');
  if (date > today) { sendJSON(res, 400, { error: '不能回放未来日期' }); return null; }
  const dates = await tradingDates();
  if (dates.length && !dates.includes(date)) { sendJSON(res, 400, { error: '非交易日或无该日数据' }); return null; }
  return dates;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const headOnly = req.method === 'HEAD';
  try {
    if (req.method === 'GET' || headOnly) {
      // ── 只读 API（GET 绝不改状态） ──
      if (p === '/api/health') return sendJSON(res, 200, { ok: true, mode: engine.mode, dataDate: engine.dataDate, quotes: engine.quotes.size, ts: Date.now() });
      if (p === '/api/state') return sendJSON(res, 200, await augmentedState());
      if (p === '/api/signals') {
        const date = url.searchParams.get('date') || undefined;
        return sendJSON(res, 200, { items: ledger.listSignals({ date, limit: 1000 }) });
      }
      if (p === '/api/review') return sendJSON(res, 200, ledger.stats());
      // ── 回放只读接口（规格说明2） ──
      if (p === '/api/replay/dates') {
        const dates = await tradingDates();
        return sendJSON(res, 200, { dates: dates.slice(-20).reverse() });
      }
      if (p === '/api/replay') {
        const date = url.searchParams.get('date') || '';
        if (!await validateReplayDate(res, date)) return;
        const sigNames = new Map(ledger.listSignals({ date, limit: 1000 }).map((s) => [s.code, s.name]));
        const day = await buildReplayDay({
          ledger, engine, date,
          nameOf: (code) => engine.quotes.get(code)?.name || sigNames.get(code) || code,
        });
        return sendJSON(res, 200, day);
      }
      if (p === '/api/replay/minutes') {
        const date = url.searchParams.get('date') || '';
        const dates = await validateReplayDate(res, date);
        if (!dates) return;
        const codes = (url.searchParams.get('codes') || '').split(',').map((s) => s.trim()).filter(Boolean);
        if (!codes.length || codes.length > 40 || codes.some((c) => !/^\d{6}$/.test(c))) {
          return sendJSON(res, 400, { error: 'codes 须为 1–40 个 6 位代码，逗号分隔' });
        }
        const out = await getReplayMinutes({ ledger, date, codes, latestDate: dates[dates.length - 1] });
        return sendJSON(res, 200, out);
      }
      if (p === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
          Connection: 'keep-alive', ...SECURITY_HEADERS,
        });
        res.write(`event: snapshot\ndata: ${JSON.stringify(await augmentedState())}\n\n`);
        if (headOnly) return res.end();
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      if (p === '/' || p === '/index.html') { if (await serveIndex(req, res, headOnly)) return; }
      if (serveStatic(req, res, p, headOnly)) return;
      return sendJSON(res, 404, { error: 'not found' });
    }
    if (req.method === 'POST' && p === '/api/scan') {
      if (!SCAN_TOKEN || req.headers['x-token'] !== SCAN_TOKEN) return sendJSON(res, 403, { error: 'token required' });
      engine.refreshSnapshot().catch(() => {});
      return sendJSON(res, 202, { ok: true, note: 'scan triggered' });
    }
    // 没有 DELETE / PUT / PATCH 任何路由 —— 账本不可删改
    return sendJSON(res, 405, { error: 'method not allowed' });
  } catch (e) {
    return sendJSON(res, 500, { error: String(e?.message || e) });
  }
});

// ── 定时循环：全市场快照 60s（实盘）/ 订阅行情 5s / 心跳 15s / 全量快照广播 30s / 结算 10min ──
setInterval(() => emit('heartbeat', { ts: Date.now(), delaySec: engine.delaySec(), mode: engine.mode }), 15000);
// 每 30s 向所有 SSE 客户端广播一次全量 snapshot：候选/梯队/情绪/预选/信号状态
// 不依赖 quote 增量与手动刷新即保持新鲜（客户端断开清理沿用 clients 集合与 emit 的剔除逻辑）
setInterval(() => { augmentedState().then((st) => emit('snapshot', st)).catch(() => {}); }, 30000);
setInterval(() => { engine.refreshSubscribed().catch(() => {}); }, 5000);
setInterval(() => { engine.refreshSnapshot().catch(() => {}); }, 60000);
setInterval(() => { runSettlements(ledger, (s) => emit('settle', s)).catch(() => {}); }, 600000);

// 先监听再初始化：首页/健康检查立即可用，引擎在后台完成首次快照与回放扫描
server.listen(PORT, '127.0.0.1', () => console.log(`StockPredictor V2 listening on http://127.0.0.1:${PORT}`));
engine.init().then(() => console.log(`[engine] ready mode=${engine.mode} dataDate=${engine.dataDate}`))
  .catch((e) => console.error('init failed', e));
