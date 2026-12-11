// 信号引擎：三条通道（竞价预判 / 盘中上车 / 尾盘预判）+ 统一硬过滤 + 情绪闸门。
// 逻辑来源见 规格说明：Momentum Burst（盘中）、VCP 收缩（尾盘/候选）、Episodic Pivot（竞价）。
// 信号一旦生成立即写入 append-only 账本，引擎此后永不修改/删除它。
import fs from 'node:fs';
import path from 'node:path';
import { getQuotes, getMarketSnapshot, getDailyKline, getMinute, minuteStats, tradingOffsetOf } from './quotes.js';
import { boardOf, limitPctOf, limitUpPrice, intradayRange, isMainBoard } from './board.js';
import { runSettlements, evaluateExitTrigger, exitRetPct, intradayBreach } from './settle.js';

const nowHM = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
/** 当前本地时刻 'HH:MM' —— 实盘信号的 signal_time 一律取实际锁定时刻，不写通道名义时间
 * （曾把竞价信号一律写 09:25、尾盘一律写 14:45，导致 09:30 才锁定的票显示 09:25）。
 * 回放 demo 信号例外：其 signal_time 是模拟时刻（如用日K复现的 09:25/14:00/14:45），保持原样。 */
const nowTimeStr = () => new Date().toTimeString().slice(0, 5);
const todayStr = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD (本地时区)

export function isTradingTime(d = new Date()) {
  const day = d.getDay(); if (day === 0 || day === 6) return false;
  const hm = d.getHours() * 60 + d.getMinutes();
  return hm >= 555 && hm <= 905; // 09:15–15:05
}

/** 统一硬过滤：沪深主板资格（60/00，非主板买不了，2026-12-07 用户投诉后补齐）、
 *  非ST、非停牌、有量、流通市值 15–500 亿、未封死涨停、离涨停 ≥1.5% 空间 */
export function hardFilter(q) {
  if (!q || !q.price || q.volume <= 0) return '停牌/无量';
  if (!isMainBoard(q.code)) return '非沪深主板';
  if (/ST/i.test(q.name)) return 'ST';
  if (q.floatCapYi && (q.floatCapYi < 15 || q.floatCapYi > 500)) return '市值不在15-500亿';
  const lu = q.limitUp || limitUpPrice(q.prevClose, q.code, q.name);
  if (lu > 0 && q.price >= lu - 0.005) return '已封死涨停';
  if (lu > 0 && q.price > lu / 1.015) return '距涨停不足1.5%';
  return null;
}

function scoreOf(parts) { return Math.max(0, Math.min(100, Math.round(parts.reduce((a, b) => a + b, 0)))); }

/**
 * 通道每日锁定上限（按日累计，账本当日已发数扣减）。数量纪律（2026-12-07 用户定）：
 * 站点是辅助买入决定，信号必须限量并按期望排名，推一堆等于没推。
 * A 竞价 3（冰点 1）为既有口径；B 盘中 3、C 尾盘 3 为本次补齐（此前 B/C 无上限，
 * 2026-12-07 B 通道修复后 26 分钟锁 22 只）。上限是数量纪律，不是阈值调参。
 */
export const CHANNEL_CAPS = { auction: 3, intraday: 3, tail: 3 };

/** 通道上限可配置：环境变量 SP_CAP_AUCTION / SP_CAP_INTRADAY / SP_CAP_TAIL 覆盖默认值
 *  （非负整数；改后重启服务生效）。用户资金只能同时持有几只，上限数字由用户可改。 */
export function channelCaps(env = process.env) {
  const pick = (key, dflt) => {
    const n = Number(env[key]);
    return Number.isInteger(n) && n >= 0 ? n : dflt;
  };
  return {
    auction: pick('SP_CAP_AUCTION', CHANNEL_CAPS.auction),
    intraday: pick('SP_CAP_INTRADAY', CHANNEL_CAPS.intraday),
    tail: pick('SP_CAP_TAIL', CHANNEL_CAPS.tail),
  };
}

export function channelRemain(ledger, date, channel, cap) {
  const already = ledger.listSignals({ date }).filter((s) => s.channel === channel).length;
  return { already, remain: Math.max(0, cap - already) };
}

/**
 * 梯队日K缓存是否过旧（纯函数）：历史必须覆盖到「dataDate 的前一交易日」，
 * 否则数连板会跳过中间交易日少算一板（2026-12-07 收盘核查：旧口径按自然日差 >4 判旧，
 * 周五缓存到下周二差 4 天不算旧，周一那根 K 永远补不进来）。
 * prevTradingDay 取自茅台日K日历（部署手册 §10 的日历基准）；无日历时退回自然日差 >=4。
 * 10 分钟成功节流：长假后缓存本就完整时，避免每轮快照重复拉取同一批票。
 */
export function ladderStale(lastBarDate, prevTradingDay, dataDate, okAtMs, nowMs) {
  if (!lastBarDate) return true;
  const throttled = okAtMs > 0 && nowMs - okAtMs < 10 * 60_000;
  if (prevTradingDay) return lastBarDate < prevTradingDay && !throttled;
  if (!dataDate) return false;
  const gapDays = (Date.parse(dataDate) - Date.parse(lastBarDate)) / 86400_000;
  return gapDays >= 4 && !throttled;
}

/** 通道暂停开关：环境变量 SP_PAUSED_CHANNELS=auction,intraday,tail（逗号分隔），默认全开。
 *  暂停只停新锁定，已锁信号照常结算与展示。改开关需改 systemd Environment 后重启服务。 */
export function pausedChannels(envVal = process.env.SP_PAUSED_CHANNELS) {
  return new Set(String(envVal || '').split(',').map((s) => s.trim()).filter(Boolean));
}

/**
 * 期望分（0–100）：锁定排序与页面排名的唯一依据，公式写死于此并同步逻辑手册/logic.html。
 * 每一项都对应一个续涨概率的理由（2026-12-07 按用户规格重定义，旧公式只奖量能与涨幅，
 * 把追尖顶的票排最前——当日分时复盘证据：锁时远离均价的票回撤最深）：
 * - 量能加速：资金正在涌入的强度，动量延续的燃料。
 * - 均价位置：站上均价说明日内买方占优；但偏离过大是追高透支，按偏离扣分。
 * - 涨幅空间：涨幅越接近涨停，次日溢价空间越小、买入成本越高，空间越大分越高。
 * - 昨日板状态：昨涨停/断板代表题材与资金记忆，续涨概率高于无板票。
 * - 流通市值：30–150 亿弹性与流动性最平衡；过大拉升费力，过小流动性差。
 * - 形态收缩（C）：波动越收缩，突破后的方向延续越可信；均线多头越陡趋势越明确。
 */
export function floatCapScore(yi) {
  if (!yi || yi <= 0) return 8; // 市值未知：中性偏低，不奖不罚
  if (yi >= 30 && yi <= 150) return 15;
  if (yi >= 15 && yi <= 300) return 10;
  return 5;
}
export function prevStatusScore(status) {
  return status === '涨停' ? 15 : status === '断板' ? 10 : 5;
}
/** A 期望分：量比强度 35 + 高开贴近 2% 25 + 昨日板状态 20（涨停20/断板12）+ 市值 20 */
export function aExpectationScore(vR, gapPct, status, floatCapYi) {
  return scoreOf([
    Math.min(35, vR * 9),
    Math.max(0, 25 - Math.abs(gapPct - 2) * 7),
    status === '涨停' ? 20 : 12,
    Math.round(floatCapScore(floatCapYi) / 15 * 20),
  ]);
}
/** B 期望分：量能加速 30 + 均价位置 20 + 涨幅空间 20 + 昨日板状态 15 + 市值 15 */
export function bExpectationScore({ pct, volAccel, vwapExtPct, prevStatus, floatCapYi }) {
  const volPart = Math.min(30, Math.max(0, (volAccel - 1.8) / 2.2 * 30));
  const vwapPart = 20 * Math.max(0, 1 - Math.max(0, (vwapExtPct ?? 0) - 1) / 6);
  const roomPart = 20 * Math.max(0, 1 - pct / 10);
  return scoreOf([volPart, vwapPart, roomPart, prevStatusScore(prevStatus), floatCapScore(floatCapYi)]);
}
/** C 期望分：收缩强度 30 + 多头强度 20 + 贴顶 20 + 换手 15 + 市值 15 */
export function cExpectationScore({ range15, maSpreadPct, priceHighRatio, turnoverPct, floatCapYi }) {
  return scoreOf([
    Math.min(30, Math.max(0, (1.15 - range15) / 0.15 * 30)),
    Math.min(20, Math.max(0, (maSpreadPct ?? 0) / 3 * 20)),
    Math.min(20, Math.max(0, ((priceHighRatio ?? 0.97) - 0.97) / 0.03 * 20)),
    Math.min(15, (turnoverPct || 0) * 2),
    floatCapScore(floatCapYi),
  ]);
}

/**
 * 旧公式（v1）信号的展示分重算：账本 score 是锁定时刻的旧公式分数（append-only 不可改），
 * 但旧公式只奖量能与涨幅、把追尖顶排最前（2026-12-07 禾元生物旧分 100 居首、实际浮亏 -6%）。
 * 展示层用现行公式按锁定时刻的原始输入重算 scoreCurrent 用于排名与展示，账本原分保留并标注。
 */
export const SCORE_V2_CUTOFF = Date.parse('2026-12-07T12:26:00+08:00'); // 期望分 v2 上线时刻
export function scoreFormulaOf(s) {
  const t = Date.parse(s.created_at || '');
  return Number.isFinite(t) && t >= SCORE_V2_CUTOFF ? 'v2' : 'v1';
}
/** 锁定时点的均价偏离%：分时点截到 signal_time（含），累计量加权 VWAP 与信号价之差 */
export function vwapExtAtLock(points, signalTime, signalPrice) {
  const cut = String(signalTime || '').replace(':', '').padStart(4, '0');
  const pts = (points || []).filter((p) => String(p.time).padStart(4, '0') <= cut);
  if (!pts.length) return null;
  let pv = 0, vol = 0;
  for (const pt of pts) { const dv = Math.max(0, pt.cumVol - vol); pv += pt.price * dv; vol = pt.cumVol; }
  if (vol <= 0) return null;
  return (signalPrice / (pv / vol) - 1) * 100;
}
export function recomputeDisplayScore(s, { points, prevStatus, floatCapYi } = {}) {
  if (scoreFormulaOf(s) === 'v2') return s.score;
  const reason = s.reason || '';
  if (s.channel === 'intraday') {
    const m = /涨幅([\d.]+)%/.exec(reason); const v = /量能([\d.]+)倍/.exec(reason);
    if (!m || !v || !points) return null;
    const ext = vwapExtAtLock(points, s.signal_time, s.signal_price);
    if (ext == null) return null;
    return bExpectationScore({ pct: +m[1], volAccel: +v[1], vwapExtPct: ext, prevStatus, floatCapYi });
  }
  if (s.channel === 'auction') {
    const g = /高开([\d.]+)%/.exec(reason); const v = /量比\(估算\)([\d.]+)/.exec(reason);
    if (!g || !v) return null;
    return aExpectationScore(+v[1], +g[1], reason.includes('昨涨停') ? '涨停' : '断板', floatCapYi);
  }
  return null;
}

/**
 * B 通道入场闸门（2026-12-09 用户拍板，证据：12-07 全部 27 只结算反事实）：
 * ① 均价偏离上限：锁时价高出分时均价 >3% 不锁（12-07 拦下 6 只全止损，保留组转正）。
 * ② 新高新鲜度折中：日内高点形成 >30 分钟且锁时价未刷新日高（贴旧高）不锁；
 *    正在刷新日高（price>=high）的突破不拦。禾盛新材（高点 59 分钟、贴旧高）由此拦截。
 * 早盘量能窗口完整性：分时覆盖 <30 个交易分钟时量能倍数无对照窗口（曾兜底 9.99 形同虚设），不评估。
 * 返回拦截原因键（earlyWindow|vwapCap|staleHigh）或 null。
 */
export function highAgeMinutes(points, lockTime) {
  if (!points?.length) return null;
  let hi = -Infinity, hiTime = null;
  for (const p of points) { if (p.price > hi) { hi = p.price; hiTime = p.time; } }
  if (hiTime == null) return null;
  return tradingOffsetOf(String(lockTime).replace(':', '')) - tradingOffsetOf(hiTime);
}
export function bGateBlock({ vwapExtPct, highAgeMin, price, high, coverageMin }) {
  if (coverageMin != null && coverageMin < 30) return 'earlyWindow';
  if (vwapExtPct > 3) return 'vwapCap';
  if (highAgeMin != null && highAgeMin > 30 && price < high) return 'staleHigh';
  return null;
}

/**
 * B 两段确认锁定（2026-12-10 用户拍板）：直线拉升的顶点恰好同时满足全部触发条件，
 * 立即锁定等于买在尖顶。触发只登记待确认；15 个交易分钟后仍守住触发价
 * （期间最低价 ≥ 触发价×99% 且确认价 ≥ 触发价）才按确认价锁定，守不住放弃。
 * 证据（12-09/10 共 7 只 B 信号）：赢家锁后 30 分钟均在锁价上方，输家全部跌回下方。
 */
export const CONFIRM_MINUTES = 15;
export function confirmDecision({ price, triggerPrice, windowLow }) {
  if (price == null || windowLow == null || !(triggerPrice > 0)) return 'wait';
  if (windowLow < triggerPrice * 0.99) return 'discard';
  return price >= triggerPrice ? 'confirm' : 'discard';
}

/**
 * 强势确认路径（2026-12-11 用户指出）：规则不能只有横盘一条。直线冲板、根本不回调的
 * 龙头票（横店影视 10:13 触发、10:24 逼近涨停被硬过滤误杀、10:35 封板）等 15 分钟等于错过。
 * 待确认期间涨幅 ≥8.5% 且量能 ≥2 倍、仍在冲高 → 立即确认；已封板 → 按涨停价封板确认
 * （打板排队口径，逻辑页明示）。横盘路径不变。
 */
export function fastPathDecision({ pct, volAccel, price, high, vwapExtPct, sealed }) {
  if (sealed) return 'seal';
  if (pct >= 8.5 && volAccel >= 2.0 && price >= high * 0.995 && vwapExtPct <= 8) return 'fast';
  return null;
}

/**
 * 板块龙头（2026-12-11 用户定义：板块最先启动、涨势最猛）。
 * 行业映射 lib/sectors.json（东财行业分类，静态文件，行业变更极少）。
 * 龙头判定：本板块涨幅第一 + 板块至少 3 只涨超 3%（板块共振）+ 自身涨幅 ≥5%
 * + 属于板块首波启动（首次涨超 3% 的时刻不晚于板块最早者 10 分钟）。
 * 龙头触发即锁定，不等横盘确认；待确认期间成为龙头也立即确认。
 */
let SECTORS = {};
try { SECTORS = JSON.parse(fs.readFileSync(new URL('./sectors.json', import.meta.url), 'utf8')); } catch { /* 无映射时龙头路径自动失效 */ }
export function sectorStatsOf(quotes, sectorMap = SECTORS) {
  const m = new Map();
  for (const q of quotes) {
    const s = sectorMap[q.code];
    if (!s || !q.price) continue;
    let st = m.get(s);
    if (!st) { st = { sector: s, count: 0, up3: 0, sealed: 0, leaderCode: null, leaderPct: -Infinity }; m.set(s, st); }
    st.count++;
    if (q.pct >= 3) st.up3++;
    const lu = q.limitUp || limitUpPrice(q.prevClose, q.code, q.name);
    if (lu > 0 && q.price >= lu - 0.005) st.sealed++;
    if (q.pct > st.leaderPct) { st.leaderPct = q.pct; st.leaderCode = q.code; }
  }
  return m;
}
export function isSectorLeader(q, stats, firstCrossOff, sectorFirstOff) {
  if (!stats || stats.leaderCode !== q.code) return false;
  if (stats.up3 < 3 || q.pct < 5) return false;
  if (firstCrossOff != null && sectorFirstOff != null && firstCrossOff > sectorFirstOff + 10) return false;
  return true;
}

/** 合格名单按期望分降序（同分按成交额降序）取前 remain 只锁定 */
export function selectByExpectation(list, remain) {
  return [...list].sort((a, b) => b.score - a.score || (b.q.amountWan || 0) - (a.q.amountWan || 0)).slice(0, remain);
}

/**
 * 某根日K的涨停/断板状态（判定只用该日与前一交易日数据，09:25 前完全可知）：
 * rows[i] 为目标日、rows[i-1] 为其前一交易日。
 * 涨停 = 收盘封住涨停价（0.995 容差，与原 scanReplay limitClose 口径一致）；
 * 断板 = 盘中摸到涨停价但收盘未封。返回 '涨停' | '断板' | null。
 */
export function boardStatusAt(rows, i, code, name = '') {
  if (!rows || i < 1 || i >= rows.length) return null;
  const lu = limitUpPrice(rows[i - 1].close, code, name);
  if (!(lu > 0)) return null;
  if (rows[i].close >= lu * 0.995) return '涨停';
  if (rows[i].high >= lu * 0.995) return '断板';
  return null;
}

/** rows 最后一根为目标日时的涨停/断板状态 */
export function prevBoardStatus(rows, code, name = '') {
  if (!rows || !rows.length) return null;
  return boardStatusAt(rows, rows.length - 1, code, name);
}

export class Engine {
  constructor(ledger, emit) {
    this.ledger = ledger; this.emit = emit;
    this.codes = []; this.quotes = new Map();
    this.mode = 'replay'; this.dataDate = null; this.lastQuoteAt = null;
    this.sentiment = null; this.ladder = []; this.candidates = [];
    this.preAuction = []; // 竞价预选：昨日涨停/断板的票，09:25 竞价确认后才锁定为信号
    this.subscribed = new Set(); this.subQuotes = new Map();
    this._scanning = false; this._replayLoaded = false;
    this._poolCache = null; // 回放日K池缓存 {date, all, top}，按 dataDate 复用
    this.bScan = null; // B 通道最近一轮评估摘要（可观测性：入围/分钟拉取/量能最高值/发出数），state 透出
    this._displayScores = new Map(); // signal_id -> 现行公式重算展示分（旧公式信号专用，输入为锁定时刻原始数据，结果不变）
    for (const d of ledger.listDisplayScores()) this._displayScores.set(d.signal_id, d.score); // 重启回读已落账的重算分
    this._klineFailAt = new Map(); // 梯队日K拉取失败冷却（code -> 失败时刻）：数据源全灭时避免每轮重试拖长快照
    this._klineOkAt = new Map(); // 梯队日K拉取成功时刻（code -> 时刻）：成功节流，防完整缓存被每轮重拉
    this._calFetchAt = 0; // 茅台日历K最近拉取时刻：非交易时段滚动 dataDate 的节流
    this.cScan = null; // C 通道最近一轮评估摘要（与 bScan 对称，state 透出）
    this._postLock = new Map(); // 当日信号锁后价格极值 signal_id -> {min,max}：触线判定只看锁定之后的价格
    this.bPending = new Map(); // B 待确认登记（落盘 data/bpending.json，重启/部署不丢失）
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(ledger.dir, 'bpending.json'), 'utf8'));
      for (const p of saved) this.bPending.set(p.code, p);
    } catch { /* 无文件=无待确认 */ }
  }

  _savePending() {
    try { fs.writeFileSync(path.join(this.ledger.dir, 'bpending.json'), JSON.stringify([...this.bPending.values()])); } catch { /* 落盘失败不阻断扫描 */ }
  }

  async init() {
    await this.refreshSnapshot();
    // 启动即结算历史未结算信号（有 T+1 数据的）
    await runSettlements(this.ledger, (s) => this.emit('settle', s)).catch(() => {});
  }

  /** 全市场快照 + 情绪 + 梯队 + 候选/信号扫描 */
  async refreshSnapshot() {
    if (this._scanning) return;
    this._scanning = true;
    try {
      const t0 = Date.now();
      const snap = await getMarketSnapshot();
      this.quotes = snap.quotes;
      this.codes = snap.universe.map((u) => u.code);
      if (this.quotes.size < 100) return;
      this.lastQuoteAt = new Date();
      if (isTradingTime()) { this.dataDate = todayStr(); this.mode = 'live'; }
      else {
        // 非交易时段：以茅台日K最后一根的日期为「最近交易日」。
        // 缓存最后一根早于今日时必须重拉日历K（5 分钟节流）：收盘后数据源发布今日K，
        // dataDate 随之滚动到今日，梯队/预选/待结算口径才与今日行情一致
        // （旧口径只在缓存为空时拉取，2026-12-07 收盘后 dataDate 停在上周五，
        //  梯队把周一行情按周五口径数板、华映科技 4 板只显示 3 板）。
        let rows = this.ledger.getKlines('600519', 5);
        const maxDate = rows.length ? rows[rows.length - 1].date : null;
        if ((!maxDate || maxDate < todayStr()) && Date.now() - this._calFetchAt >= 5 * 60_000) {
          this._calFetchAt = Date.now();
          try {
            const fetched = await getDailyKline('600519', 30);
            if (fetched.length) { this.ledger.cacheKlines('600519', fetched); rows = fetched; }
          } catch { /* 拉不到保持旧日历，下一轮再试 */ }
        }
        const nextDate = rows.length ? rows[rows.length - 1].date : todayStr();
        if (this.dataDate && nextDate !== this.dataDate) console.log(`[engine] dataDate roll ${this.dataDate} -> ${nextDate} (replay calendar)`);
        this.dataDate = nextDate;
        this.mode = 'replay';
      }
      this.computeSentiment();
      await this.buildLadder();
      if (this.mode === 'live') { await this.scanLive(); await this.checkExitTriggers().catch(() => {}); await this.refreshDisplayScores().catch(() => {}); }
      else if (!this._replayLoaded) { await this.scanReplay(); this._replayLoaded = true; }
      if (this.mode !== 'live') await this.refreshDisplayScores().catch(() => {}); // 回放时段也要重算今日实盘信号展示分
      this._observeSignalPrices();
      await this.buildPreAuction().catch(() => {});
      this.buildCandidates();
      console.log(`[engine] snapshot ${this.quotes.size} quotes in ${Date.now() - t0}ms mode=${this.mode} date=${this.dataDate}`);
    } finally { this._scanning = false; }
  }

  computeSentiment() {
    let limitUp = 0, broken = 0;
    for (const q of this.quotes.values()) {
      if (!q.prevClose || q.volume <= 0) continue;
      const lu = q.limitUp || limitUpPrice(q.prevClose, q.code, q.name);
      if (lu <= 0) continue;
      const sealed = q.price >= lu - 0.005; // 封板=价到涨停价（分精度，只留半分浮点容差；原 0.999 比例容差随股价放大，差3分也误计）
      const touched = q.high >= lu - 0.005;
      if (sealed) limitUp++;
      else if (touched) broken++;
    }
    const breakRate = limitUp + broken ? Math.round(broken / (limitUp + broken) * 1000) / 10 : 0;
    const frozen = limitUp < 25 || breakRate > 50;
    this.sentiment = {
      limitUp, broken, breakRate, frozen,
      level: frozen ? '冰点' : (limitUp >= 60 && breakRate < 30 ? '高潮' : (limitUp >= 30 ? '发酵' : '分歧')),
      gateNote: frozen ? '情绪闸门开启：仅竞价通道可发 1 只「冰点试错」，盘中/尾盘通道关闭' : '情绪闸门未触发',
    };
  }

  /**
   * 连板梯队：对今日涨停票数连板（最多查 48 只，按成交额优先）。
   * 2026-12-07 诊断后重写。原实现全场只剩 boards=1，两个叠加病因：
   *  ① 腾讯 fqkline 盘中返回的日K只到上一交易日（实测周一 10:00 拉到的最后一根仍是周五），
   *     直接用它数连板，今天这一板永远数不到；
   *  ② 48 只 Promise.all 全并发拉K 大面积失败（实测 41/48 返回 HTML 错误页），catch 后一律兜底 1 板。
   * 新口径：历史只用已完成交易日（date < dataDate）——优先 ledger 缓存，缓存缺失/过旧
   * （历史未覆盖到前一交易日，判旧见 ladderStale）的票以 ≤3 并发分批补拉、失败重试 1 次；
   * 今日 bar 一律用快照行情拼（open/high/low/现价即盘中 close），与历史拼接后数连板。
   * 拉取仍失败且无缓存的票才兜底 1 板，失败数打日志（[ladder] kline fetch: x/y ok, z failed）。
   */
  async buildLadder() {
    const sealed = [...this.quotes.values()]
      .filter((q) => { const lu = q.limitUp || limitUpPrice(q.prevClose, q.code, q.name); return lu > 0 && q.price >= lu - 0.005; })
      .sort((a, b) => b.amountWan - a.amountWan).slice(0, 120); // 上限120覆盖全场封板（原48按成交额截断漏列低成交额连板票，2026-12-09实测漏3只）；补拉仍走缓存优先+≤3并发+10分钟冷却
    const histOf = new Map(); // code -> 已完成交易日的日K（升序）
    const jobs = [];
    const nowMs = Date.now();
    // 前一交易日以茅台日K日历为准（部署手册 §10）：缓存历史必须覆盖到前一交易日，
    // 否则数连板跳过中间交易日少算一板（判旧口径见 ladderStale）。
    const calRows = this.ledger.getKlines('600519', 30)
      .filter((r) => !this.dataDate || r.date < this.dataDate);
    const prevTradingDay = calRows.length ? calRows[calRows.length - 1].date : null;
    for (const q of sealed) {
      const rows = this.ledger.getKlines(q.code, 30)
        .filter((r) => !this.dataDate || r.date < this.dataDate);
      histOf.set(q.code, rows);
      const lastBar = rows.length ? rows[rows.length - 1].date : null;
      if (ladderStale(lastBar, prevTradingDay, this.dataDate, this._klineOkAt.get(q.code) || 0, nowMs)) jobs.push(q);
    }
    // 失败冷却 10 分钟：数据源全灭（如腾讯 WAF 拦截）时，同一批票每轮重试会把快照拖到 ~40s
    // 并挤占 B 通道评估轮次；冷却期内直接用已有缓存（无缓存兜底 1 板），到期自动重试。
    const dueJobs = jobs.filter((q) => nowMs - (this._klineFailAt.get(q.code) || 0) >= 10 * 60_000);
    const cooldownSkipped = jobs.length - dueJobs.length;
    let fetchFail = 0;
    let ji = 0;
    const worker = async () => {
      while (ji < dueJobs.length) {
        const q = dueJobs[ji++];
        let got = null;
        for (let attempt = 0; attempt < 2 && !got; attempt++) {
          try { const rows = await getDailyKline(q.code, 60); if (rows.length) got = rows; } catch { /* 重试 1 次 */ }
        }
        if (got) {
          this._klineFailAt.delete(q.code);
          this._klineOkAt.set(q.code, Date.now());
          this.ledger.cacheKlines(q.code, got);
          histOf.set(q.code, got.filter((r) => !this.dataDate || r.date < this.dataDate));
        } else { fetchFail++; this._klineFailAt.set(q.code, Date.now()); }
      }
    };
    if (dueJobs.length) {
      await Promise.all(Array.from({ length: Math.min(3, dueJobs.length) }, worker));
      console.log(`[ladder] kline fetch: ${dueJobs.length - fetchFail}/${dueJobs.length} ok, ${fetchFail} failed, ${cooldownSkipped} cooldown-skipped`);
    }
    const groups = new Map();
    for (const q of sealed) {
      const hist = histOf.get(q.code) || [];
      const rows = [...hist, { date: this.dataDate, open: q.open, close: q.price, high: q.high, low: q.low, volume: q.volume }];
      let boards = 0;
      for (let i = rows.length - 1; i > 0; i--) {
        const lu = limitUpPrice(rows[i - 1].close, q.code, q.name);
        if (rows[i].close >= lu - 0.005) boards++; else break; // 历史封板同口径：收盘到涨停价才算一板
      }
      boards = Math.max(1, boards); // 无历史可用时兜底 1 板（今日已封板，至少 1 板）
      if (!groups.has(boards)) groups.set(boards, []);
      groups.get(boards).push({ code: q.code, name: q.name, board: boardOf(q.code).name, pct: q.pct, price: q.price });
    }
    this.ladder = [...groups.entries()].sort((a, b) => b[0] - a[0])
      .map(([boards, items]) => ({ boards, items: items.slice(0, 100) })); // 1板组大日可达80+只，原30截断展示
  }

  _emitSignal(sig) {
    // 板块资格兜底：非沪深主板永不锁定（硬过滤已拦，此处防任何新路径绕过）
    if (!isMainBoard(sig.code)) { console.log(`[board-guard] skip non-main-board ${sig.code} ${sig.name} channel=${sig.channel}`); return null; }
    const row = this.ledger.addSignal(sig);
    if (row) { this.subscribed.add(sig.code); this.emit('signal', row); }
    return row;
  }

  /**
   * 收尾一轮 B 通道评估：算量能最高值与人话结论，存入 this.bScan（state 透出）并打一行日志。
   * 纯可观测性，不改变任何信号条件：2026-12-07 体检发现 B 通道全程零日志，
   * 无信号时分不清是量能未达 1.8、闸门关闭还是分钟拉取失败，事后无法审计（构建日志5 §5）。
   */
  _finishBScan(info) {
    const top = [...(info.volAccelTop || [])].sort((a, b) => b.volAccel - a.volAccel).slice(0, 3);
    const volAccelMax = top.length ? top[0].volAccel : null;
    let note = info.note || '';
    if (!note) {
      if (info.paused) note = '盘中通道已暂停（配置 SP_PAUSED_CHANNELS）';
      else if (info.gate) note = '冰点闸门关闭，B通道未评估';
      else if (!info.windowOpen) note = '不在09:30-14:30窗口，B通道未评估';
      else if (info.cap != null && info.emittedToday >= info.cap) note = `今日盘中信号已达上限${info.cap}只，不再新锁`;
      else if (!info.preCount) note = '预筛无入围（涨幅/贴高/换手未达）';
      else if (!info.minuteOk) note = '分钟拉取全失败，本轮无法评估量能';
      else if (info.emitted > 0) note = `本轮确认锁定${info.emitted}只（今日累计${info.emittedToday + info.emitted}/${info.cap}）${info.pending ? `，另有${info.pending}只待确认` : ''}`;
      else if (info.pending > 0) note = `${info.pending}只已触发待确认（守住触发价满15分钟才锁定${info.discarded ? `，本轮放弃${info.discarded}只未守住` : ''}）`;
      else if (info.discarded > 0) note = `触发后未守住触发价，本轮放弃${info.discarded}只`;
      else if (info.earlyWindow > 0 && info.earlyWindow >= info.minuteOk) note = '开盘30分钟内量能窗口未满，本轮不评估量能';
      else if (volAccelMax != null && volAccelMax < 1.8) note = `量能最高${volAccelMax}倍，未达1.8门槛`;
      else if (info.vwapCap > 0 || info.staleHigh > 0) note = `入场闸门拦截：均价偏离>3% ${info.vwapCap}只 · 贴旧高 ${info.staleHigh}只`;
      else note = '量能达标但未站上分时均价';
    }
    this.bScan = { ...info, volAccelTop: top, volAccelMax, note };
    console.log(`[b-scan] time=${info.time} gate=${info.gate} window=${info.windowOpen} paused=${!!info.paused} pre=${info.preCount} minuteOk=${info.minuteOk} minuteFail=${info.minuteFail} volAccelMax=${volAccelMax ?? '-'} qualified=${info.qualified ?? 0} emitted=${info.emitted} today=${(info.emittedToday ?? 0) + info.emitted}/${info.cap ?? '-'} note=${note}`);
    return this.bScan;
  }

  /** 实盘扫描：竞价(09:25) / 盘中上车 / 尾盘(14:45) */
  async scanLive() {
    const hm = nowHM(); const date = todayStr();
    const gate = this.sentiment?.frozen;
    const pool = [...this.quotes.values()].filter((q) => !hardFilter(q));
    // A 竞价：09:20–09:35，见 scanAuction（已抽出为独立方法，便于自检直接调用）
    if (hm >= 560 && hm <= 575) await this.scanAuction(date, pool);
    // B 盘中上车：09:30–14:30（Momentum Burst 改造），冰点关闭
    // 每轮评估都记摘要（_finishBScan）：条件与阈值不变，只把入围/拉取/量能计数透出，
    // 否则无信号时无法区分量能未达、闸门关闭与分钟拉取失败（2026-12-07 体检结论）。
    const paused = pausedChannels();
    const caps = channelCaps();
    const bCap = channelRemain(this.ledger, date, 'intraday', caps.intraday);
    // 板块龙头判定准备：板块统计 + 每只票今日首次涨超 3% 的时刻（最先启动的证据）
    const secStats = sectorStatsOf(this.quotes.values());
    if (!this._firstCross || this._firstCross.date !== date) this._firstCross = { date, map: new Map() };
    const nowOff0 = tradingOffsetOf(nowTimeStr().replace(':', ''));
    for (const q of this.quotes.values()) if (q.pct >= 3 && !this._firstCross.map.has(q.code)) this._firstCross.map.set(q.code, nowOff0);
    const sectorFirstOff = (sector) => {
      let min = null;
      for (const q of this.quotes.values()) {
        if (SECTORS[q.code] !== sector || q.pct < 3) continue;
        const off = this._firstCross.map.get(q.code);
        if (off != null && (min == null || off < min)) min = off;
      }
      return min;
    };
    const leaderOf = (q) => {
      const sector = SECTORS[q.code];
      if (!sector) return null;
      const st = secStats.get(sector);
      return isSectorLeader(q, st, this._firstCross.map.get(q.code) ?? null, sectorFirstOff(sector)) ? st : null;
    };
    const bInfo = {
      at: new Date().toISOString(), time: nowTimeStr(), gate: !!gate,
      windowOpen: hm >= 570 && hm <= 870, poolCount: pool.length,
      paused: paused.has('intraday'), cap: caps.intraday, emittedToday: bCap.already, qualified: 0,
      preCount: 0, evaluated: 0, alreadyEmitted: 0,
      minuteOk: 0, minuteFail: 0, statsNull: 0,
      belowVolAccel: 0, belowVwap: 0, earlyWindow: 0, vwapCap: 0, staleHigh: 0,
      emitted: 0, pending: 0, newPending: 0, confirmed: 0, discarded: 0,
      volAccelTop: [], note: '',
    };
    // 待确认登记（落盘持久化，部署重启不丢失）
    for (const [code, p] of this.bPending) if (p.date !== date) this.bPending.delete(code);
    if ((gate || bInfo.paused || bCap.remain <= 0) && this.bPending.size) {
      for (const [code] of this.bPending) console.log(`[b-confirm] discard ${code} reason=${gate ? 'gate-frozen' : bInfo.paused ? 'paused' : 'cap-full'}`);
      bInfo.discarded += this.bPending.size;
      this.bPending.clear();
    }
    this._savePending();
    if (!gate && bInfo.windowOpen && !bInfo.paused && bCap.remain > 0) {
      const pre = pool.filter((q) => {
        const r = intradayRange(q.code);
        // 预筛放宽到临板区（涨停-0.5%）：8.5%+ 的冲板票走强势直锁，不进横盘确认
        return q.pct >= r.min && q.pct <= limitPctOf(q.code) - 0.5 && q.price >= q.high * 0.99 && q.turnoverPct >= 1;
      }).sort((a, b) => b.amountWan - a.amountWan).slice(0, 30);
      bInfo.preCount = pre.length;
      // 分钟拉取 5 并发预取（顺序拉取 30 只在数据源变慢时会拖长整轮快照），
      // 发信号仍按 pre 原顺序逐只判定，条件与去重口径不变。
      const minuteByCode = new Map(); // code -> {stats} | {fail:true}
      const todo = pre.filter((q) => {
        if (this.ledger.listSignals({ date }).some((s) => s.code === q.code && s.channel === 'intraday')) { bInfo.alreadyEmitted++; return false; }
        return true;
      });
      // 待确认的票即使已跌出预筛也要拉分时（确认判定需要触发后窗口最低价）
      const fetchList = [...todo];
      for (const code of this.bPending.keys()) {
        if (!minuteByCode.has(code) && !fetchList.some((q) => q.code === code)) {
          const q = this.quotes.get(code);
          if (q) fetchList.push(q);
        }
      }
      let mi = 0;
      const minuteWorker = async () => {
        while (mi < fetchList.length) {
          const q = fetchList[mi++];
          try { const m = await getMinute(q.code); minuteByCode.set(q.code, { stats: minuteStats(m.points), points: m.points }); }
          catch { minuteByCode.set(q.code, { fail: true }); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(5, fetchList.length || 1) }, minuteWorker));
      // 先全量评估收集合格名单，再按期望分排序取前 remain 只锁定（数量纪律，阈值不变）
      const qualified = [];
      const fastDirect = []; // 临板强势直锁（不进横盘确认）
      const leaderDirect = []; // 板块龙头直锁（最先启动+涨势最猛，不等横盘）
      for (const q of todo) {
        bInfo.evaluated++;
        const got = minuteByCode.get(q.code);
        if (!got || got.fail) { bInfo.minuteFail++; continue; } // 无分时则跳过（计数留痕，不再静默）
        const stats = got.stats;
        if (!stats) { bInfo.statsNull++; continue; }
        bInfo.minuteOk++;
        bInfo.volAccelTop.push({ code: q.code, name: q.name, pct: q.pct, volAccel: +stats.volAccel.toFixed(2), vwapOk: stats.lastPrice >= stats.vwap });
        // 入场闸门（2026-12-09 拍板）：早盘窗口完整性 → 均价偏离上限 3% → 贴旧高拦截
        const points = got.points || [];
        const coverageMin = points.length ? tradingOffsetOf(points[points.length - 1].time) : null;
        const vwapExtNow = stats.vwap > 0 ? (stats.lastPrice / stats.vwap - 1) * 100 : 0;
        const block = bGateBlock({ vwapExtPct: vwapExtNow, highAgeMin: highAgeMinutes(points, nowTimeStr()), price: q.price, high: q.high, coverageMin });
        if (block === 'earlyWindow') { bInfo.earlyWindow++; continue; }
        if (stats.volAccel < 1.8) { bInfo.belowVolAccel++; continue; }
        if (stats.lastPrice < stats.vwap) { bInfo.belowVwap++; continue; }
        // 临板区（>8%）：不走横盘确认的偏离/贴旧高闸门，改走强势直锁判定
        const r = intradayRange(q.code);
        if (q.pct > r.max) {
          const fast = fastPathDecision({ pct: q.pct, volAccel: stats.volAccel, price: q.price, high: q.high, vwapExtPct: vwapExtNow, sealed: false });
          if (fast === 'fast' && (highAgeMinutes(points, nowTimeStr()) ?? 99) <= 30) {
            let prevStatus = null;
            let done = this.ledger.getKlines(q.code, 30).filter((x) => x.date < date);
            if (done.length < 2) { try { const rows = await getDailyKline(q.code, 30); this.ledger.cacheKlines(q.code, rows); done = rows.filter((x) => x.date < date); } catch { /* 按无板计分 */ } }
            if (done.length >= 2) prevStatus = prevBoardStatus(done, q.code, q.name);
            fastDirect.push({ q, stats, prevStatus, vwapExtPct: vwapExtNow, score: bExpectationScore({ pct: q.pct, volAccel: stats.volAccel, vwapExtPct: vwapExtNow, prevStatus, floatCapYi: q.floatCapYi }) });
          }
          continue;
        }
        // 板块龙头：偏离上限放宽到 5%（板块共振补偿），其余闸门不变；龙头直锁不进待确认
        const leader = leaderOf(q);
        if (block === 'vwapCap' && !(leader && vwapExtNow <= 5)) { bInfo.vwapCap++; continue; }
        if (block === 'staleHigh' && !leader) { bInfo.staleHigh++; continue; }
        if (leader) {
          let prevStatus = null;
          let done = this.ledger.getKlines(q.code, 30).filter((x) => x.date < date);
          if (done.length < 2) { try { const rows = await getDailyKline(q.code, 30); this.ledger.cacheKlines(q.code, rows); done = rows.filter((x) => x.date < date); } catch { /* 按无板计分 */ } }
          if (done.length >= 2) prevStatus = prevBoardStatus(done, q.code, q.name);
          leaderDirect.push({ q, stats, prevStatus, vwapExtPct: vwapExtNow, sector: leader.sector, up3: leader.up3, score: bExpectationScore({ pct: q.pct, volAccel: stats.volAccel, vwapExtPct: vwapExtNow, prevStatus, floatCapYi: q.floatCapYi }) });
          continue;
        }
        // 期望分需要昨日板状态（题材/资金记忆）：缓存优先，缺数据才拉取（只对合格票）
        let prevStatus = null;
        let done = this.ledger.getKlines(q.code, 30).filter((r) => r.date < date);
        if (done.length < 2) {
          try { const rows = await getDailyKline(q.code, 30); this.ledger.cacheKlines(q.code, rows); done = rows.filter((r) => r.date < date); } catch { /* 取不到按无板计分 */ }
        }
        if (done.length >= 2) prevStatus = prevBoardStatus(done, q.code, q.name);
        const vwapExtPct = stats.vwap > 0 ? (stats.lastPrice / stats.vwap - 1) * 100 : 0;
        qualified.push({
          q, stats, prevStatus, vwapExtPct,
          score: bExpectationScore({ pct: q.pct, volAccel: stats.volAccel, vwapExtPct, prevStatus, floatCapYi: q.floatCapYi }),
        });
      }
      bInfo.qualified = qualified.length;
      // 两段确认：先判定既有待确认（满 15 交易分钟且守住触发价才锁定），再登记新触发
      const nowOff = tradingOffsetOf(nowTimeStr().replace(':', ''));
      const toConfirm = [];
      for (const [code, p] of [...this.bPending]) {
        const q = this.quotes.get(code);
        const got = minuteByCode.get(code);
        const age = nowOff - p.triggerOff;
        // 待确认期间逼近/封住涨停是最强确认，绝不能按买入硬过滤误杀（横店影视 2026-12-11 教训）：
        // 只拦资格类问题（非主板/ST/停牌），价格类约束交给确认路径判定。
        if (!q || !q.price || q.volume <= 0 || !isMainBoard(code) || /ST/i.test(q.name)) { this.bPending.delete(code); bInfo.discarded++; console.log(`[b-confirm] discard ${code} reason=ineligible`); continue; }
        if (!got || got.fail || !got.stats) { if (age > 45) { this.bPending.delete(code); bInfo.discarded++; console.log(`[b-confirm] discard ${code} reason=minute-missing`); } continue; }
        const stats = got.stats;
        const vwapExtPct = stats.vwap > 0 ? (stats.lastPrice / stats.vwap - 1) * 100 : 0;
        const lu = q.limitUp || limitUpPrice(q.prevClose, q.code, q.name);
        const sealed = lu > 0 && q.price >= lu - 0.005;
        // 强势/封板路径：不等 15 分钟，冲板即确认
        const fast = fastPathDecision({ pct: q.pct, volAccel: stats.volAccel, price: q.price, high: q.high, vwapExtPct, sealed });
        if (fast) { toConfirm.push({ q, stats, p, vwapExtPct, fast, lu }); continue; }
        // 龙头路径：待确认期间成为板块龙头（首涨+最猛）立即确认
        const leader = leaderOf(q);
        if (leader) { toConfirm.push({ q, stats, p, vwapExtPct, fast: 'leader', sector: leader.sector, up3: leader.up3 }); continue; }
        const winPts = (got.points || []).filter((pt) => tradingOffsetOf(pt.time) > p.triggerOff);
        const windowLow = winPts.length ? Math.min(...winPts.map((pt) => pt.price)) : null;
        if (windowLow != null && windowLow < p.triggerPrice * 0.99) {
          this.bPending.delete(code); bInfo.discarded++;
          console.log(`[b-confirm] discard ${code} reason=broke-hold low=${windowLow} trigger=${p.triggerPrice}`);
          continue;
        }
        if (age < CONFIRM_MINUTES) continue;
        const dec = confirmDecision({ price: q.price, triggerPrice: p.triggerPrice, windowLow });
        const gatesOk = q.price >= q.high * 0.99 && stats.lastPrice >= stats.vwap && vwapExtPct <= 3;
        if (dec === 'confirm' && gatesOk) toConfirm.push({ q, stats, p, vwapExtPct });
        else {
          this.bPending.delete(code); bInfo.discarded++;
          console.log(`[b-confirm] discard ${code} reason=${dec === 'confirm' ? 'gate-recheck' : 'not-held'} price=${q.price} trigger=${p.triggerPrice}`);
        }
      }
      toConfirm.sort((a, b) => b.p.score - a.p.score);
      for (const { q, stats, p, vwapExtPct, fast, lu, sector, up3 } of toConfirm) {
        this.bPending.delete(q.code);
        if (bInfo.emitted >= bCap.remain) { bInfo.discarded++; console.log(`[b-confirm] discard ${q.code} reason=cap-full`); continue; }
        const score = bExpectationScore({ pct: q.pct, volAccel: stats.volAccel, vwapExtPct, prevStatus: p.prevStatus, floatCapYi: q.floatCapYi });
        const lockPrice = fast === 'seal' ? lu : q.price; // 封板确认按涨停价记账（打板排队口径，逻辑页明示）
        const how = fast === 'seal' ? `触发${p.triggerTime}封板确认` : fast === 'fast' ? `触发${p.triggerTime}冲板强势确认` : fast === 'leader' ? `触发${p.triggerTime}板块龙头确认` : `触发${p.triggerTime}守住15分钟确认`;
        const row = this._emitSignal({
          signal_date: date, signal_time: nowTimeStr(),
          code: q.code, name: q.name, board: boardOf(q.code).name, channel: 'intraday',
          signal_price: lockPrice, score,
          reason: `${p.prevStatus ? `昨${p.prevStatus} · ` : ''}${how}${fast === 'leader' ? `（${sector}首涨，板块${up3}只涨超3%）` : ''} · 涨幅${q.pct}% · 15分钟量能${stats.volAccel.toFixed(1)}倍 · 均价上方${vwapExtPct.toFixed(1)}%`,
          demo: 0,
        });
        if (row) { bInfo.emitted++; bInfo.confirmed++; if (fast) bInfo.fastConfirmed = (bInfo.fastConfirmed || 0) + 1; console.log(`[b-confirm] confirm ${q.code} path=${fast || 'hold'} trigger=${p.triggerPrice}@${p.triggerTime} lock=${lockPrice}`); }
      }
      // 临板强势直锁（确认锁定之后、登记新待确认之前，按期望分竞争剩余上限）
      fastDirect.sort((a, b) => b.score - a.score);
      for (const { q, stats, score, prevStatus, vwapExtPct } of fastDirect) {
        if (this.bPending.has(q.code)) continue; // 已在待确认的由确认路径处理
        if (bInfo.emitted >= bCap.remain) break;
        const row = this._emitSignal({
          signal_date: date, signal_time: nowTimeStr(),
          code: q.code, name: q.name, board: boardOf(q.code).name, channel: 'intraday',
          signal_price: q.price, score,
          reason: `${prevStatus ? `昨${prevStatus} · ` : ''}临板强势直锁 · 涨幅${q.pct}% · 15分钟量能${stats.volAccel.toFixed(1)}倍 · 均价上方${vwapExtPct.toFixed(1)}%`,
          demo: 0,
        });
        if (row) { bInfo.emitted++; bInfo.fastConfirmed = (bInfo.fastConfirmed || 0) + 1; console.log(`[b-confirm] fast-direct ${q.code} lock=${q.price} pct=${q.pct}`); }
      }
      // 板块龙头直锁（与临板直锁同级竞争上限）
      leaderDirect.sort((a, b) => b.score - a.score);
      for (const { q, stats, score, prevStatus, vwapExtPct, sector, up3 } of leaderDirect) {
        if (this.bPending.has(q.code)) continue;
        if (bInfo.emitted >= bCap.remain) break;
        const row = this._emitSignal({
          signal_date: date, signal_time: nowTimeStr(),
          code: q.code, name: q.name, board: boardOf(q.code).name, channel: 'intraday',
          signal_price: q.price, score,
          reason: `${prevStatus ? `昨${prevStatus} · ` : ''}板块龙头直锁（${sector}首涨，板块${up3}只涨超3%） · 涨幅${q.pct}% · 15分钟量能${stats.volAccel.toFixed(1)}倍 · 均价上方${vwapExtPct.toFixed(1)}%`,
          demo: 0,
        });
        if (row) { bInfo.emitted++; bInfo.fastConfirmed = (bInfo.fastConfirmed || 0) + 1; console.log(`[b-confirm] leader-direct ${q.code} sector=${sector} lock=${q.price}`); }
      }
      // 新触发登记待确认（按期望分取前 remain 只，与既有待确认共享上限）
      const slots = Math.max(0, bCap.remain - bInfo.emitted - this.bPending.size);
      for (const { q, score, prevStatus } of selectByExpectation(qualified.filter((x) => !this.bPending.has(x.q.code)), slots)) {
        this.bPending.set(q.code, { code: q.code, name: q.name, date, triggerTime: nowTimeStr(), triggerOff: nowOff, triggerPrice: q.price, score, prevStatus });
        bInfo.newPending++;
        console.log(`[b-confirm] pending ${q.code} trigger=${q.price}@${nowTimeStr()} score=${score}`);
      }
      bInfo.pending = this.bPending.size;
      this._savePending();
    }
    this._finishBScan(bInfo);
    // C 尾盘预判：14:40–15:00（VCP 改造），冰点关闭；每日上限 caps.tail 只（数量纪律），合格按期望分排序锁定
    if (!gate && hm >= 880 && hm <= 900) {
      const cCap = channelRemain(this.ledger, date, 'tail', caps.tail);
      const cPaused = paused.has('tail');
      const pre = pool.filter((q) => q.pct >= 3 && q.pct <= 7 && q.price >= q.high * 0.97)
        .sort((a, b) => b.amountWan - a.amountWan).slice(0, 20);
      const qualified = [];
      if (!cPaused && cCap.remain > 0) {
        for (const q of pre) {
          if (this.ledger.listSignals({ date }).some((s) => s.code === q.code && s.channel === 'tail')) continue;
          let rows = this.ledger.getKlines(q.code, 30);
          if (rows.length < 15) { try { rows = await getDailyKline(q.code, 60); this.ledger.cacheKlines(q.code, rows); } catch { continue; } }
          if (rows.length < 15) continue;
          const last15 = rows.slice(-15);
          const range15 = Math.max(...last15.map((r) => r.close)) / Math.min(...last15.map((r) => r.close));
          const ma5 = last15.slice(-5).reduce((a, r) => a + r.close, 0) / 5;
          const ma15 = last15.reduce((a, r) => a + r.close, 0) / 15;
          if (range15 > 1.15 || ma5 < ma15) continue; // 非收缩/非多头
          qualified.push({ q, range15, score: cExpectationScore({ range15, maSpreadPct: (ma5 / ma15 - 1) * 100, priceHighRatio: q.high > 0 ? q.price / q.high : 0.97, turnoverPct: q.turnoverPct, floatCapYi: q.floatCapYi }) });
        }
      }
      let cEmitted = 0;
      for (const { q, range15, score } of selectByExpectation(qualified, cCap.remain)) {
        const row = this._emitSignal({
          signal_date: date, signal_time: nowTimeStr(), code: q.code, name: q.name,
          board: boardOf(q.code).name, channel: 'tail', signal_price: q.price, score,
          reason: `尾盘涨幅${q.pct}% 收盘贴近日高 · 15日波动收缩(振幅${((range15 - 1) * 100).toFixed(1)}%) · 多头排列`,
          demo: 0,
        });
        if (row) cEmitted++;
      }
      // C 评估摘要与 B 对称透出：合格名单（代码+期望分）必须留痕，否则上限截断了谁事后无从审计
      const cTop = [...qualified].sort((a, b) => b.score - a.score).slice(0, 8)
        .map(({ q, score }) => ({ code: q.code, name: q.name, score }));
      this.cScan = {
        at: new Date().toISOString(), time: nowTimeStr(), paused: cPaused,
        pre: pre.length, qualified: qualified.length, emitted: cEmitted,
        today: cCap.already + cEmitted, cap: caps.tail, top: cTop,
      };
      console.log(`[c-scan] time=${nowTimeStr()} paused=${cPaused} pre=${pre.length} qualified=${qualified.length} emitted=${cEmitted} today=${cCap.already + cEmitted}/${caps.tail} top=${cTop.map((t) => `${t.code}:${t.score}`).join(',') || '-'}`);
    }
  }

  /**
   * A 竞价通道（实盘，09:20–09:35 由 scanLive 调用）：
   * 前置（2026-12-05 口径对齐）：昨日涨停封板或昨日断板 —— 与回放 A 通道同一判定
   * （boardStatusAt，只用昨日与前日日K，09:25 前完全可知）；取不到日K 的票直接跳过。
   * 其余条件不变：高开 0.5%~4%、竞价额 ≥1000万、量比(估算)≥1.5；
   * 在满足前置的候选里按量比排序，冰点闸门只发 1 只、非冰点最多 3 只 ——
   * 上限按「当日累计」扣减（账本里当日已发竞价信号数），不是每次扫描独立计算：
   * 09:20–09:35 窗口内 scanLive 会多次调用本方法，合计不得超限
   * （2026-12-07 实测教训：09:25 与 09:30 两次扫描各发 1 只冰点试错，合计 2 只越限）。
   * 量比估算：竞价量(约10分钟窗口) / 过去5日每分钟均量 = volume / avgVol5 * 24；
   * avgVol5 只用已完成交易日的日K（剔除当日未走完的 bar）。
   */
  async scanAuction(date, poolArg) {
    if (pausedChannels().has('auction')) { console.log('[a-scan] auction channel paused by SP_PAUSED_CHANNELS'); return; }
    const gate = this.sentiment?.frozen;
    const pool = poolArg || [...this.quotes.values()].filter((q) => !hardFilter(q));
    const pre = pool.filter((q) => {
      const gap = (q.open / q.prevClose - 1) * 100;
      return gap >= 0.5 && gap <= 4 && q.amountWan >= 1000;
    }).sort((a, b) => b.amountWan - a.amountWan).slice(0, 30); // 8→30：给前置过滤留足候选
    const cands = [];
    for (const q of pre) {
      let rows = this.ledger.getKlines(q.code, 30);
      let done = rows.filter((r) => r.date < date); // 已完成交易日（昨日及更早）
      if (done.length < 5) {
        try { rows = await getDailyKline(q.code, 30); this.ledger.cacheKlines(q.code, rows); done = rows.filter((r) => r.date < date); }
        catch { continue; }
      }
      if (done.length < 5) continue; // 日K 不足（含取不到）→ 跳过，不发信号
      const status = prevBoardStatus(done, q.code, q.name); // 昨日涨停/断板前置
      if (!status) continue;
      const avgVol5 = done.slice(-5).reduce((a, r) => a + r.volume, 0) / 5;
      const vR = avgVol5 > 0 ? q.volume / avgVol5 * 24 : 0;
      if (vR >= 1.5) cands.push({ q, vR, status });
    }
    cands.sort((a, b) => b.vR - a.vR);
    const cap = gate ? 1 : channelCaps().auction;
    const already = this.ledger.listSignals({ date }).filter((s) => s.channel === 'auction').length;
    const remain = Math.max(0, cap - already);
    for (const { q, vR, status } of cands.slice(0, remain)) {
      this._emitSignal({
        signal_date: date, signal_time: nowTimeStr(), code: q.code, name: q.name,
        board: boardOf(q.code).name, channel: 'auction', signal_price: q.open,
        score: aExpectationScore(vR, (q.open / q.prevClose - 1) * 100, status, q.floatCapYi),
        reason: `昨${status} + 竞价高开${((q.open / q.prevClose - 1) * 100).toFixed(1)}% 量比(估算)${vR.toFixed(1)}${gate ? ' · 冰点试错' : ''}`,
        demo: 0,
      });
    }
  }

  /**
   * 回放日K池：先统一硬过滤，再拉日K，最后按「昨日（dataDate 前一交易日）成交量」
   * 排序取前 160 作为工作池 —— 选池排序只用 09:25 前可知的信息，
   * 不再用当日成交额排序（那是收盘后才知道的事后视角）。
   * 拉取预算：硬过滤后的全集约数千只，逐只拉日K 不现实，故先按代码做确定性
   * 哈希抽样 800 只（与当日行情无关、无信息偏倚）再拉取，结果按 dataDate 缓存复用。
   * 返回 {date, all, top}：all 为抽样内全部带K票（按昨日量降序），top = all 前 160。
   */
  async _fetchReplayPool() {
    const date = this.dataDate;
    if (this._poolCache?.date === date) return this._poolCache;
    const filtered = [...this.quotes.values()].filter((q) => !hardFilter(q));
    const hash = (s) => { let x = 5381; for (const c of s) x = ((x * 33) ^ c.charCodeAt(0)) >>> 0; return x; };
    const sampled = filtered.sort((a, b) => hash(a.code) - hash(b.code)).slice(0, 800);
    const withK = [];
    let ki = 0;
    const kWorker = async () => {
      while (ki < sampled.length) {
        const q = sampled[ki++];
        try {
          let rows = this.ledger.getKlines(q.code, 90);
          if (rows.length < 20 || rows[rows.length - 1].date < date) {
            rows = await getDailyKline(q.code, 90); this.ledger.cacheKlines(q.code, rows);
          }
          if (rows.length >= 20) withK.push({ q, rows });
        } catch { /* skip */ }
      }
    };
    await Promise.all(Array.from({ length: 8 }, kWorker));
    // 昨日成交量 = 日K 倒数第二根（dataDate 前一交易日）的 volume（日K 无 amount 字段，用 volume）
    const yVol = (rows) => rows[rows.length - 2]?.volume || 0;
    withK.sort((a, b) => yVol(b.rows) - yVol(a.rows));
    this._poolCache = { date, all: withK, top: withK.slice(0, 160) };
    return this._poolCache;
  }

  /** 回放扫描：用最近交易日日K复现三通道演示信号（demo=1，页面标注回放）
   * 注意：demo 信号的 signal_time 是模拟时刻（09:25/14:00/14:45，由日K复现的通道时点），
   * 不是真实写入时刻 —— 这与实盘信号不同：实盘 signal_time 一律为实际锁定时刻（nowTimeStr）。 */
  async scanReplay() {
    const date = this.dataDate; if (!date) return;
    // 已有实盘信号的交易日不再补发回放演示信号：demo 只填无实盘的交易日（如周末上线演示），
    // 否则收盘后重启会往实盘日账本里追加 demo 信号污染复盘统计（append-only 删不掉）。
    if (this.ledger.listSignals({ date }).some((s) => !s.demo)) {
      await runSettlements(this.ledger, (s) => this.emit('settle', s)).catch(() => {});
      return;
    }
    const gate = this.sentiment?.frozen;
    const { top: withK } = await this._fetchReplayPool();
    const dayBar = ({ rows }) => rows[rows.length - 1];
    const prevBar = ({ rows }) => rows[rows.length - 2];
    let aCount = 0, bCount = 0, cCount = 0; // 回放与实盘同上限（数量纪律）
    for (const item of withK) {
      const { q, rows } = item; const bar = dayBar(item), prev = prevBar(item);
      const n = rows.length;
      const gap = (bar.open / prev.close - 1) * 100;
      const prevStatus = boardStatusAt(rows, n - 2, q.code, q.name); // 昨日（dataDate 前一日）涨停/断板
      // A 竞价回放：昨日涨停/断板 + 今日高开 0.5~4%（均为 09:25 可知；
      // 2026-12-05 已删除原「当日收红」条件 —— 收盘才知道，属事后视角）
      if (aCount < (gate ? 1 : 3) && prevStatus && gap >= 0.5 && gap <= 4 && !hardFilter({ ...q, price: bar.open })) {
        if (this._emitSignal({
          signal_date: date, signal_time: '09:25', code: q.code, name: q.name, board: boardOf(q.code).name,
          channel: 'auction', signal_price: bar.open, score: 72,
          reason: `回放：昨${prevStatus} + 竞价高开${gap.toFixed(1)}%${gate ? ' · 冰点试错' : ''}`,
          demo: 1,
        })) aCount++;
      }
      if (gate) continue;
      // 注意：B/C 回放用当日收盘数据复现形态（演示口径），不是盘中逐时可知的信息，
      // 与实盘 B/C 通道的逐时触发不可直接等同，见 构建日志3.md。
      // B 盘中回放：涨幅区间 + 收盘贴顶 + 量能≥1.8倍于5日均量
      const r = intradayRange(q.code);
      const pct = (bar.close / prev.close - 1) * 100;
      const vol5 = rows.slice(n - 6, n - 1).reduce((a, x) => a + x.volume, 0) / 5;
      if (bCount < channelCaps().intraday && pct >= r.min && pct <= r.max && bar.close >= bar.high * 0.99 && vol5 > 0 && bar.volume >= vol5 * 1.8 && !hardFilter(q)) {
        if (this._emitSignal({
          signal_date: date, signal_time: '14:00', code: q.code, name: q.name, board: boardOf(q.code).name,
          channel: 'intraday', signal_price: bar.close, score: 68,
          reason: `回放：涨幅${pct.toFixed(1)}% 收盘突破贴顶 · 量能${(bar.volume / vol5).toFixed(1)}倍于5日均量`,
          demo: 1,
        })) bCount++;
      }
      // C 尾盘回放：涨幅 3~7% + 贴顶 + 15日收缩 + 多头
      const last15 = rows.slice(-15);
      const range15 = Math.max(...last15.map((x) => x.close)) / Math.min(...last15.map((x) => x.close));
      const ma5 = last15.slice(-5).reduce((a, x) => a + x.close, 0) / 5;
      const ma15 = last15.reduce((a, x) => a + x.close, 0) / 15;
      if (cCount < channelCaps().tail && pct >= 3 && pct <= 7 && bar.close >= bar.high * 0.97 && range15 <= 1.15 && ma5 >= ma15 && !hardFilter(q)) {
        if (this._emitSignal({
          signal_date: date, signal_time: '14:45', code: q.code, name: q.name, board: boardOf(q.code).name,
          channel: 'tail', signal_price: bar.close, score: 70,
          reason: `回放：尾盘涨幅${pct.toFixed(1)}% 贴近日高 · 15日振幅${((range15 - 1) * 100).toFixed(1)}%收缩 · 多头排列`,
          demo: 1,
        })) cCount++;
      }
    }
    // 回放信号若已有次日K（演示日非最后交易日时）会被 settle 流程处理；演示日即最近交易日则保持持有中
    await runSettlements(this.ledger, (s) => this.emit('settle', s)).catch(() => {});
  }

  /**
   * 竞价预选名单（preAuction）：09:25 之前用当时可知信息展示「昨涨停/昨断板」的票，
   * 最多 20 只、按目标日成交量降序（日K 无 amount 字段，用 volume 代替成交额排序），
   * 每只标注 prevStatus 与 note='09:25 竞价确认后锁定' —— 只是展示，不落账本、不算信号。
   * 口径：
   *  - 实盘模式：目标日 = 最近已完成交易日（日K 中 date < 今日 的最后一根）。
   *  - 回放模式：按规格口径，目标日 = dataDate 的前一交易日（与回放 A 通道模拟
   *    dataDate 当日竞价的「昨日」一致）。注意盘前（00:00–09:15 引擎处于回放模式）
   *    名单会比实盘口径慢一个交易日，09:15 切实盘后自动按实盘口径重建，见 构建日志3。
   * 硬过滤在此放行「已封死涨停 / 距涨停不足1.5%」两项（那是信号时点的买入约束，
   * 预选阶段目标日本身封板正是入选理由），其余（ST/停牌/无量/市值 15–500 亿）照常。
   */
  async buildPreAuction(hmOverride) {
    // 实盘过 09:35 竞价窗口后预选名单失去意义：不再构建（前端本就隐藏，state 同步清空防误读）
    if (this.mode === 'live' && (hmOverride ?? nowHM()) > 575) { this.preAuction = []; return; }
    const list = [];
    const seen = new Set();
    const consider = (q, rows, idx) => {
      if (!q || seen.has(q.code) || idx < 1) return;
      const status = boardStatusAt(rows, idx, q.code, q.name);
      if (!status) return;
      const hf = hardFilter(q);
      if (hf && hf !== '已封死涨停' && hf !== '距涨停不足1.5%') return;
      seen.add(q.code);
      list.push({
        code: q.code, name: q.name, board: boardOf(q.code).name, prevStatus: status,
        note: '09:25 竞价确认后锁定', _vol: rows[idx]?.volume || 0,
      });
    };
    if (this.mode === 'live') {
      const today = todayStr();
      const pool = [...this.quotes.values()].filter((q) => !hardFilter(q))
        .sort((a, b) => b.amountWan - a.amountWan).slice(0, 300); // 仅作查K顺序，名单排序用目标日量
      let pi = 0;
      const worker = async () => {
        while (pi < pool.length) {
          const q = pool[pi++];
          let rows = this.ledger.getKlines(q.code, 60);
          let done = rows.filter((r) => r.date < today);
          if (done.length < 3) {
            try { rows = await getDailyKline(q.code, 60); this.ledger.cacheKlines(q.code, rows); done = rows.filter((r) => r.date < today); }
            catch { continue; }
          }
          consider(q, done, done.length - 1);
        }
      };
      await Promise.all(Array.from({ length: 8 }, worker));
    } else {
      const { all } = await this._fetchReplayPool();
      for (const { q, rows } of all) {
        const last = rows.length - 1;
        if (rows[last]?.date !== this.dataDate) continue;
        consider(q, rows, last - 1); // 目标日 = dataDate 前一交易日
      }
      // 当日封板梯队票的日K已由 buildLadder 缓存，补查其目标日状态（回放池硬过滤已剔除当日封板票）
      for (const g of this.ladder) for (const it of g.items) {
        if (seen.has(it.code)) continue;
        const rows = this.ledger.getKlines(it.code, 60);
        const last = rows.length - 1;
        if (rows[last]?.date !== this.dataDate) continue;
        consider(this.quotes.get(it.code) || { code: it.code, name: it.name, price: rows[last].close, prevClose: rows[last - 1]?.close || 0, volume: 1, floatCapYi: 0 }, rows, last - 1);
      }
    }
    list.sort((a, b) => b._vol - a._vol);
    this.preAuction = list.slice(0, 20).map(({ _vol, ...rest }) => rest);
    for (const c of this.preAuction) this.subscribed.add(c.code);
  }

  /** 候选队列 ≤5：未触发、写明触发条件；盘中通道达上限/暂停/冰点时不展示；收盘自动过期 */
  buildCandidates() {
    // 候选是「盘中通道的触发预告」：盘中通道今日已达上限/被暂停/冰点关闸时，
    // 候选触发也不会转信号，继续展示只会误导决策——直接不展示（2026-12-07 用户投诉后收敛）。
    const b = this.bScan;
    if (this.mode === 'live' && b && (b.paused || b.gate || (b.cap != null && b.emittedToday >= b.cap))) {
      this.candidates = [];
      const today0 = this.ledger.listSignals({ date: this.dataDate });
      for (const s of today0) this.subscribed.add(s.code);
      for (const s of this.ledger.pendingSignals()) this.subscribed.add(s.code);
      return;
    }
    const list = [];
    const all = [...this.quotes.values()];
    const secStats = sectorStatsOf(all);
    for (const q of all) {
      if (hardFilter(q)) continue;
      const r = intradayRange(q.code);
      if (q.pct >= 1 && q.pct < r.min && q.price >= q.high * 0.97) {
        // 候选分（≠期望分）：离触发距离 60 + 昨日板状态 15（仅缓存，不联网）+ 市值 15。
        // 距离用归一化进度（pct / 本板块触发线），不能用绝对涨幅（触发线按板块缩放）。
        const done = this.ledger.getKlines(q.code, 5).filter((x) => x.date < this.dataDate);
        const prev = done.length >= 2 ? prevBoardStatus(done, q.code, q.name) : null;
        const sec = SECTORS[q.code] ? secStats.get(SECTORS[q.code]) : null;
        list.push({
          code: q.code, name: q.name, board: boardOf(q.code).name, price: q.price, pct: q.pct,
          sector: SECTORS[q.code] || null, sectorUp3: sec ? sec.up3 : 0, sectorLeader: !!(sec && sec.leaderCode === q.code && sec.up3 >= 3),
          trigger: `涨幅达 ${r.min}% 且突破日内高点 ${q.high}，同时 15 分钟量能 ≥ 前 15 分钟 1.8 倍、站上分时均价 → 转盘中上车信号`,
          score: Math.round((q.pct / r.min) * 60 + prevStatusScore(prev) + floatCapScore(q.floatCapYi)),
          _amt: q.amountWan || 0,
        });
      }
    }
    list.sort((a, b) => b.score - a.score || b._amt - a._amt);
    for (const c of list) delete c._amt;
    this.candidates = list.slice(0, 5);
    for (const c of this.candidates) this.subscribed.add(c.code);
    // 订阅集 = 今日信号 + 昨日未结算信号 + 候选（控量）；昨日信号结算完成前价格必须持续更新
    const today = this.ledger.listSignals({ date: this.dataDate });
    for (const s of today) this.subscribed.add(s.code);
    for (const s of this.ledger.pendingSignals()) this.subscribed.add(s.code);
  }

  /** 订阅票高频行情（SSE quote 增量） */
  async refreshSubscribed() {
    const codes = [...this.subscribed].slice(0, 60);
    if (!codes.length) return;
    const m = await getQuotes(codes, { batch: 60, concurrency: 2 });
    for (const [code, q] of m) this.subQuotes.set(code, q);
    if (m.size) { this.lastQuoteAt = new Date(); this.emit('quote', this.subPayload()); }
    this._observeSignalPrices();
  }

  /**
   * 记录当日未结算信号的锁后价格极值（触线判定依据）。
   * 全天 low/high 含锁定前走势：盘中信号在日内高点附近锁定，早盘低点几乎必然低于 -3% 线，
   * 用全天 low 判定会把每只信号都误报触线（2026-12-07 部署后实测 27 只中 25 只误报）。
   * 故只跟踪锁定之后观察到的现价极值（快照 60s + 订阅 5s 两路喂入）。
   * 进程重启后极值从当前价重新起算：重启前触线又收回的情形可能漏报，正在触线的仍可由现价判定。
   * 昨日信号不走此路：其 T+1 当日全天 OHLC 即锁后行情，出场触发由 checkExitTriggers 判定。
   */
  _observeSignalPrices() {
    if (!this.dataDate) return;
    for (const s of this.ledger.pendingSignals()) {
      if (s.signal_date !== this.dataDate) continue;
      const q = this.subQuotes.get(s.code) || this.quotes.get(s.code);
      if (!q || !(q.price > 0)) continue;
      const cur = this._postLock.get(s.id);
      if (!cur) this._postLock.set(s.id, { min: q.price, max: q.price });
      else { cur.min = Math.min(cur.min, q.price); cur.max = Math.max(cur.max, q.price); }
    }
  }

  /** 未结算信号的触线判定：昨日信号用 T+1 当日 OHLC，当日信号用锁后极值（无极值时退回现价） */
  _breachOf(s, q) {
    if (s.settled || !q) return null;
    if (s.signal_date < this.dataDate) return intradayBreach(s.signal_price, q);
    const ex = this._postLock.get(s.id);
    return intradayBreach(s.signal_price, ex ? { low: ex.min, high: ex.max } : { low: q.price, high: q.price });
  }

  subPayload() {
    return [...this.subQuotes.values()].map((q) => ({
      code: q.code, price: q.price, pct: q.pct, high: q.high, low: q.low, time: q.time,
    }));
  }

  delaySec() {
    if (this.mode !== 'live') return null;
    // 腾讯行情时间戳与本地时间差
    const any = [...(this.subQuotes.size ? this.subQuotes.values() : this.quotes.values())][0];
    if (!any?.time) return null;
    const t = any.time;
    const stamp = new Date(`${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(8, 10)}:${t.slice(10, 12)}:${t.slice(12, 14)}`);
    return Math.max(0, Math.round((Date.now() - stamp.getTime()) / 1000));
  }

  /**
   * 盘中出场触发检查：昨日未结算信号在 T+1 当日一命中出场条件（高开≥2%/止损-3%/止盈+6%），
   * 立刻记触发事件并透出 state（页面可见通知），final 触发（高开/止损）当场结算，
   * 止盈为待收盘确认（同日再触止损则收盘结算按止损计，保守口径不变）。
   * 只在 T+1 日K尚未形成时评估；T+1 bar 已存在（收盘后/已过 T+1 日）时由批结算按完整日K处理。
   */
  async checkExitTriggers() {
    if (this.mode !== 'live' || !this.dataDate) return;
    const pending = this.ledger.pendingSignals().filter((s) => s.signal_date < this.dataDate);
    if (!pending.length) return;
    const recorded = new Map();
    for (const t of this.ledger.listExitTriggers()) recorded.set(t.signal_id, t);
    for (const sig of pending) {
      let rows = this.ledger.getKlines(sig.code, 400);
      if (!rows.length || rows[rows.length - 1].date < sig.signal_date) {
        try {
          const fetched = await getDailyKline(sig.code, 120);
          if (fetched.length) { this.ledger.cacheKlines(sig.code, fetched); rows = fetched; }
        } catch { continue; }
      }
      if (rows.some((k) => k.date > sig.signal_date)) continue; // T+1 bar 已形成，批结算处理
      const q = this.quotes.get(sig.code);
      if (!q || !(q.volume > 0)) continue;
      // 09:25 竞价落定后开盘价才可信（以行情时间戳为准，无时间戳时退回本地时钟）
      const qTimeOk = q.time ? String(q.time).slice(8, 12) >= '0925' : nowHM() >= 565;
      if (!qTimeOk) continue;
      const trig = evaluateExitTrigger(sig.signal_price, q);
      if (!trig) continue;
      const ret_pct = exitRetPct(sig.signal_price, trig.exit_price);
      const prev = recorded.get(sig.id);
      if (!prev || prev.exit_reason !== trig.exit_reason) {
        const row = this.ledger.addExitTrigger(sig, {
          trigger_date: this.dataDate, trigger_time: nowTimeStr(),
          exit_reason: trig.exit_reason, exit_price: trig.exit_price, ret_pct, final: trig.final,
        });
        recorded.set(sig.id, row);
        console.log(`[exit-trigger] ${sig.code} ${sig.name} ${trig.exit_reason} @${trig.exit_price} final=${trig.final} signal=${sig.signal_date}#${sig.id}`);
        this.emit('exit_trigger', row);
      }
      if (trig.final) {
        const row = this.ledger.addSettlement(sig.id, {
          settle_date: this.dataDate, exit_price: trig.exit_price, exit_reason: trig.exit_reason, ret_pct,
        });
        if (row) {
          console.log(`[exit-trigger] settled #${sig.id} ${sig.code} ${trig.exit_reason} ret=${ret_pct}%`);
          this.emit('settle', { ...row, code: sig.code, name: sig.name });
        }
      }
    }
  }

  /** 旧公式信号的展示分重算（每信号只算一次：输入是锁定时刻的原始数据，结果恒定，算出即落账持久化）。
   *  覆盖 dataDate 与自然日两批信号：收盘后 dataDate 滚动前，今日实盘信号的展示分也要重算，
   *  否则重启后页面回潮旧公式分（2026-12-07 收盘核查浏览器实测禾元旧分 100 居首）。
   *  分时只认信号日当天的点（getMinute 只给最近交易日，跨日点算出的 VWAP 偏离是错的）。 */
  async refreshDisplayScores() {
    const dates = [...new Set([this.dataDate, todayStr()].filter(Boolean))];
    for (const date of dates) {
      for (const s of this.ledger.listSignals({ date })) {
        if (this._displayScores.has(s.id)) continue;
        if (scoreFormulaOf(s) === 'v2') { this._displayScores.set(s.id, s.score); continue; }
        let points = null;
        if (s.channel === 'intraday') {
          try {
            const m = await getMinute(s.code);
            if (m.date === s.signal_date.replaceAll('-', '')) points = m.points;
          } catch { /* 取不到本轮不算，下轮快照重试（信号日当天有效） */ }
        }
        const done = this.ledger.getKlines(s.code, 30).filter((r) => r.date < s.signal_date);
        const prevStatus = done.length >= 2 ? prevBoardStatus(done, s.code, s.name) : null;
        const sc = recomputeDisplayScore(s, { points, prevStatus, floatCapYi: this.quotes.get(s.code)?.floatCapYi });
        if (sc != null) { this._displayScores.set(s.id, sc); this.ledger.addDisplayScore(s.id, sc); }
      }
    }
  }

  state() {
    // 可见口径：今日信号 + 昨日未结算信号（持续可见至结算完成）+ 今日刚结算的昨日信号
    // （结算当日仍展示出场结果，次日转复盘页历史）。旧口径只列 dataDate 当日信号，
    // 昨日信号跨日即从页面消失、触发出场条件也无人报信（2026-12-07 用户指出）。
    const all = this.dataDate ? this.ledger.listSignals({ limit: 1000 }) : [];
    const signals = all
      .filter((s) => s.signal_date === this.dataDate || !s.settled || s.settle_date === this.dataDate)
      .sort((a, b) => a.id - b.id);
    const triggers = new Map();
    for (const t of this.ledger.listExitTriggers()) triggers.set(t.signal_id, t);
    const live = signals.map((s) => {
      const q = this.subQuotes.get(s.code) || this.quotes.get(s.code);
      // 展示层纠正存量信号时间（账本 append-only 一字不改）：旧实盘信号的 signal_time
      // 曾写通道名义时间（竞价一律 09:25），与实际锁定时刻（created_at）不符 ——
      // 实盘（demo=0）对外一律以 created_at 换算的本地 HH:MM 为准；
      // demo 信号的 signal_time 是模拟时刻，保持账本原值。
      let shown = s;
      if (!s.demo && s.created_at) {
        const d = new Date(s.created_at);
        if (!Number.isNaN(d.getTime())) shown = { ...s, signal_time: d.toTimeString().slice(0, 5) };
      }
      return {
        ...shown, nowPrice: q && q.price > 0 ? q.price : null, floatPct: q && q.price > 0 ? +((q.price / s.signal_price - 1) * 100).toFixed(2) : null,
        pending: !s.settled && s.signal_date < this.dataDate,
        exitTrigger: triggers.get(s.id) || null,
        // 当日触线提示（展示专用）：锁定之后价格触及 -3%/+6% 线即标记（见 _breachOf），
        // 页面据此亮出「已触线」状态；不落账、不改 T+1 结算口径（见 settle.intradayBreach）
        breach: this._breachOf(s, q),
        stopPrice: +(s.signal_price * 0.97).toFixed(2), takePrice: +(s.signal_price * 1.06).toFixed(2),
        // 展示分：旧公式信号用现行公式重算（账本 score 不动，scoreFormula 标注来源）；
        // 实盘旧公式信号重算未得时给 null（页面显示「—」并沉底），不回潮展示旧公式分
        scoreCurrent: this._displayScores.get(s.id) ?? ((s.demo || scoreFormulaOf(s) === 'v2') ? s.score : null),
        scoreFormula: scoreFormulaOf(s),
      };
    });
    return {
      mode: this.mode, dataDate: this.dataDate, serverTime: new Date().toISOString(),
      lastQuoteAt: this.lastQuoteAt?.toISOString() || null, delaySec: this.delaySec(),
      sentiment: this.sentiment, ladder: this.ladder, bScan: this.bScan, cScan: this.cScan,
      bPending: [...(this.bPending?.values() ?? [])].map((p) => ({ code: p.code, name: p.name, triggerTime: p.triggerTime, triggerPrice: p.triggerPrice, score: p.score, sector: SECTORS[p.code] || null, nowPrice: this.quotes.get(p.code)?.price ?? null })),
      signals: live, pendingCount: live.filter((s) => s.pending).length,
      candidates: this.candidates, preAuction: this.preAuction, quotes: this.subPayload(),
    };
  }
}
