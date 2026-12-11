// 首页：首屏用服务端内嵌 boot 数据立即渲染（不等 SSE），随后 SSE 增量（快照/行情/新信号/结算/心跳）。
// 纯表格渲染，行内无按钮、不做详情跳转。价格变动只做 300ms 数字颜色闪烁，无位移动画。
const $ = (id) => document.getElementById(id);
const CH = { auction: '竞价预判', intraday: '盘中上车', tail: '尾盘预判' };
const priceCell = new Map(); // code -> {el, price, signalPrice?, prevClose?, pctEl?}
let lastTickAt = Date.now();

const pctClass = (v) => (v == null ? 'flat' : (v > 0 ? 'up' : (v < 0 ? 'down' : 'flat')));
const fmtPct = (v) => (v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2) + '%');
const arrow = (v) => (v == null ? '' : (v > 0 ? '▲' : (v < 0 ? '▼' : '')));

function renderIndices(list) {
  const box = $('indices');
  if (!box) return;
  if (!list || !list.length) { box.innerHTML = '<span class="idx">指数 —</span>'; return; }
  box.innerHTML = list.map((i) =>
    `<span class="idx">${i.name}<b class="idx-v">${i.price}</b> <span class="${pctClass(i.pct)}">${arrow(i.pct)}${fmtPct(i.pct)}</span></span>`).join('');
}

function renderPreAuction(st) {
  const panel = $('preAuctionPanel');
  const box = $('preAuction');
  if (!panel || !box) return;
  const list = st.preAuction || [];
  // 显示口径：
  // - 空数组 → 整区块隐藏（不显示空盒子）。
  // - 回放模式 → 只要有数据就渲染，标题旁标注「回放」。
  // - 实盘模式 → 仅 09:25 竞价锁定前展示；过点自动隐藏。判断优先用 state 的
  //   lastQuoteAt（无则 serverTime，均为服务端时间）换算本地时分是否已过 09:25；
  //   时间字段缺失/判断不了时，兜底口径为「当日 signals 非空则隐藏」。
  let show = list.length > 0;
  const rpBadge = $('preAuctionReplay');
  if (rpBadge) rpBadge.hidden = !(show && st.mode === 'replay');
  if (show && st.mode === 'live') {
    let past0925 = false;
    const t = st.lastQuoteAt || st.serverTime;
    if (t) {
      const d = new Date(t);
      if (!Number.isNaN(d.getTime())) past0925 = d.getHours() * 60 + d.getMinutes() > 9 * 60 + 25;
    }
    if (past0925 || (st.signals || []).length > 0) show = false;
  }
  panel.hidden = !show;
  if (!show) return;
  const rows = list.map((c) => `<tr>
    <td class="l">${c.code}</td><td class="l">${c.name}</td><td class="l">${c.board}</td>
    <td class="l"><span class="badge ${c.prevStatus === '涨停' ? 'prev-up' : 'prev-broken'}">${c.prevStatus}</span></td>
    <td class="trigger">${c.note || ''}</td></tr>`).join('');
  box.innerHTML = `<div class="tbl-wrap"><table><thead><tr><th class="l">代码</th><th class="l">名称</th><th class="l">板块</th>
    <th class="l">昨日状态</th><th class="l">说明</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function renderSignals(signals, dataDate, mode) {
  const box = $('signals');
  if (!signals.length) { box.innerHTML = '<div class="empty">暂无已锁定信号。平台宁可空仓，不凑数发信号。</div>'; return; }
  // 排序：昨日待结算在前（先处理出场）→ 今日未结算按期望分从高到低（买入决策序）→ 已结算沉底（只看结果）
  const grp = (s) => (s.pending ? 0 : (s.settled ? 2 : 1));
  const ordered = [...signals].sort((a, b) => {
    const ga = grp(a), gb = grp(b);
    if (ga !== gb) return ga - gb;
    if (ga === 1) return (b.scoreCurrent ?? -1) - (a.scoreCurrent ?? -1) || a.id - b.id; // 无重算分的旧公式信号沉底，不拿旧分排名
    return a.id - b.id;
  });
  let rank = 0;
  // 分组展示（2026-12-10 用户要求）：昨日待出场 / 今日信号 / 已结算 三组分隔，
  // 一眼分清「要处理出场的」「今天可买的」「已成历史的」，不再靠日期前缀猜。
  const GRP_HEAD = [
    { t: '昨日待出场', hint: 'T+1 出场判定中，触线即按规则卖出' },
    { t: '今日信号', hint: '按期望分排序，#1 为首选' },
    { t: '已结算', hint: '结果已定，仅供复盘' },
  ];
  const grpCount = [0, 0, 0]; ordered.forEach((s) => grpCount[grp(s)]++);
  let lastGrp = -1;
  const rows = ordered.map((s) => {
    const g = grp(s);
    let head = '';
    if (g !== lastGrp) { lastGrp = g; head = `<tr class="grp-head grp-${g}"><td colspan="11">${GRP_HEAD[g].t} · ${grpCount[g]} 只<span class="small">（${GRP_HEAD[g].hint}）</span></td></tr>`; }
    // 出场状态：已结算 / 盘中已触发出场条件（止盈待收盘确认）/ 当日已触 -3%/+6% 线 /
    // 昨日信号待结算 / 今日信号持有中。触线只提示不卖出：当日买入受 T+1 约束，明日按出场规则处理。
    const breachTxt = s.breach === 'stop' ? '已触-3%止损线 · 明日T+1处理'
      : s.breach === 'take' ? '已触+6%止盈线 · 明日T+1处理' : '';
    const status = s.settled ? `已结算 ${s.exit_reason} ${fmtPct(s.ret_pct)}`
      : s.exitTrigger ? `已触发${s.exitTrigger.exit_reason}${s.exitTrigger.final ? '，结算中' : '（待收盘确认）'}`
      : breachTxt ? `<b class="breach-txt">${breachTxt}</b>`
      : s.pending ? '待结算（T+1 进行中）' : '持有中（T+1 结算）';
    // 日期前缀按真实今天判断（回放模式 dataDate 是回放日，按它判断会把今天的信号标日期、昨天的反而不标）
    const todayStr = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD（本地时区）
    const when = s.signal_date && (mode === 'replay' || s.signal_date !== todayStr) ? `${s.signal_date.slice(5)} ${s.signal_time}` : s.signal_time;
    const rankTxt = grp(s) === 1 ? ` <span class="small">#${++rank}</span>` : ''; // 名次只给今日可决策信号
    const rowCls = ' sig-row' + (!s.settled && s.breach ? ` breach-${s.breach}` : '') + (g === 0 ? ' pending-row' : '') + (g === 2 ? ' settled-row' : '');
    return `${head}<tr class="${rowCls}">
      <td class="l">${s.code}</td><td class="l">${s.name}${s.demo ? ' <span class="badge replay">回放</span>' : ''}<div class="small">${s.reason || ''}</div></td>
      <td class="l">${s.board}</td><td class="l">${CH[s.channel] || s.channel}</td>
      <td>${when}</td><td>${s.signal_price}</td>
      <td data-price="${s.code}">${s.nowPrice ?? '—'}</td>
      <td data-float="${s.code}" class="${pctClass(s.floatPct)}">${fmtPct(s.floatPct)}</td>
      <td>${s.scoreCurrent ?? '—'}${rankTxt}</td><td class="l">${status}</td>
      <td class="l small">止损 ${s.stopPrice ?? '—'} / 止盈 ${s.takePrice ?? '—'} / 高开≥2%竞价卖</td></tr>`;
  }).join('');
  box.innerHTML = `<div class="tbl-wrap"><table><thead><tr>
    <th class="l">代码</th><th class="l">名称</th><th class="l">板块</th><th class="l">通道</th>
    <th>信号时间</th><th>信号价</th><th>现价</th><th>浮动%</th><th>期望分</th><th class="l">状态</th><th class="l">出场价位</th>
    </tr></thead><tbody>${rows}</tbody></table></div>`;
  priceCell.clear();
  const sigMap = new Map(signals.map((s) => [s.code, s]));
  const floatEls = new Map();
  box.querySelectorAll('[data-float]').forEach((el) => floatEls.set(el.dataset.float, el));
  box.querySelectorAll('[data-price]').forEach((el) => {
    const s = sigMap.get(el.dataset.price);
    priceCell.set(el.dataset.price, {
      el, price: parseFloat(el.textContent) || null,
      signalPrice: s ? s.signal_price : null, // 浮动% = 现价/信号价 - 1
      pctEl: floatEls.get(el.dataset.price) || null,
    });
  });
}

function renderCandidates(list, st) {
  const box = $('candidates');
  // 待确认行：已触发盘中条件、正在 15 分钟守住确认期（确认后才锁定为信号）
  const pend = (st && st.bPending) || [];
  const pendHtml = pend.length ? `<div class="tbl-wrap"><table><tbody>${pend.map((p) => {
    const hold = p.nowPrice != null ? (p.nowPrice / p.triggerPrice - 1) * 100 : null;
    return `<tr class="pending-confirm"><td class="l">${p.code}</td><td class="l">${p.name} <span class="badge confirm">待确认</span>${p.sector ? `<div class="small">${p.sector}</div>` : ''}</td>
    <td class="l">触发 ${p.triggerTime} @${p.triggerPrice}</td><td>${p.nowPrice ?? '—'}</td>
    <td class="${pctClass(hold)}">${hold == null ? '—' : fmtPct(hold)}</td>
    <td class="trigger">守住触发价满 15 分钟才锁定（期间跌破 99% 放弃）</td></tr>`;
  }).join('')}</tbody></table></div>` : '';
  if (!list.length && !pend.length) {
    const b = st && st.bScan;
    let msg = '暂无候选。';
    if (st && st.mode === 'live' && b) {
      if (b.gate) msg = '情绪冰点，盘中通道关闭，候选不展示（闸门打开后自动恢复）。';
      else if (b.paused) msg = '盘中通道已暂停，候选不展示。';
      else if (b.cap != null && b.emittedToday >= b.cap) msg = '盘中通道今日已达上限，候选触发也不会转信号，故不再展示。';
    }
    box.innerHTML = `<div class="empty">${msg}</div>`;
    return;
  }
  const rows = list.map((c) => `<tr>
    <td class="l">${c.code}</td><td class="l">${c.name}${c.sectorLeader ? ' <span class="badge confirm">板块龙头</span>' : ''}${c.sector ? `<div class="small">${c.sector}${c.sectorUp3 >= 3 ? ` · 板块${c.sectorUp3}只涨超3%` : ''}</div>` : ''}</td><td class="l">${c.board}</td>
    <td data-price="${c.code}">${c.price}</td><td data-pct="${c.code}" class="${pctClass(c.pct)}">${fmtPct(c.pct)}</td>
    <td class="trigger">${c.trigger}</td></tr>`).join('');
  box.innerHTML = pendHtml + (list.length ? `<div class="tbl-wrap"><table><thead><tr><th class="l">代码</th><th class="l">名称</th><th class="l">板块</th>
    <th>现价</th><th>涨幅</th><th class="l">等什么触发条件</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty">暂无候选。</div>');
  const candMap = new Map(list.map((c) => [c.code, c]));
  const pctEls = new Map();
  box.querySelectorAll('[data-pct]').forEach((el) => pctEls.set(el.dataset.pct, el));
  box.querySelectorAll('[data-price]').forEach((el) => {
    if (priceCell.has(el.dataset.price)) return; // 信号行已注册（带 signalPrice），优先
    const c = candMap.get(el.dataset.price);
    // 候选行无 prevClose 字段：由渲染时的 price 与 pct 反推（pct 为 2 位小数，反推误差 <0.01%）
    const prevClose = c && c.pct > -100 ? c.price / (1 + c.pct / 100) : null;
    priceCell.set(el.dataset.price, {
      el, price: parseFloat(el.textContent) || null,
      prevClose, pctEl: pctEls.get(el.dataset.price) || null,
    });
  });
}

function renderBScan(st) {
  const el = $('bScan');
  if (!el) return;
  const b = st.bScan;
  // 回放模式不跑实盘 B/C 评估 → 不显示，避免拿回放口径冒充实盘评估
  if (!b || st.mode !== 'live') { el.textContent = ''; return; }
  let txt;
  if (b.gate || !b.windowOpen || b.paused || (b.cap != null && b.emittedToday >= b.cap)) txt = `盘中评估 ${b.time}：${b.note}`;
  else {
    const top = b.volAccelTop && b.volAccelTop[0] ? `（最高 ${b.volAccelTop[0].code}）` : '';
    txt = `盘中评估 ${b.time}：预筛入围 ${b.preCount} 只 · 分钟拉取成功 ${b.minuteOk}/失败 ${b.minuteFail + b.statsNull} · 量能最高 ${b.volAccelMax ?? '—'} 倍${top}（门槛 1.8）· 本轮发出 ${b.emitted} 只 · 今日盘中累计 ${(b.emittedToday || 0) + b.emitted}/${b.cap ?? '—'}`;
  }
  const c = st.cScan;
  if (c) {
    const topTxt = c.top && c.top.length ? `（合格前列 ${c.top.slice(0, 3).map((t) => `${t.name}${t.score}`).join('、')}）` : '';
    txt += ` · 尾盘评估 ${c.time}：预筛 ${c.pre} 只 · 合格 ${c.qualified} 只${topTxt} · 本轮发出 ${c.emitted} 只 · 今日尾盘累计 ${c.today}/${c.cap}`;
  }
  el.textContent = txt;
}

function renderLadder(ladder) {
  const box = $('ladder');
  if (!ladder.length) { box.innerHTML = '<div class="empty">暂无涨停梯队数据。</div>'; return; }
  box.innerHTML = ladder.map((g) => `<div class="ladder-group"><div class="boards">${g.boards} 连板（${g.items.length} 只）</div>` +
    g.items.map((i) => `<span class="chip">${i.name} ${i.code} <span class="up">${fmtPct(i.pct)}</span></span>`).join('') + '</div>').join('');
}

function renderState(st) {
  lastTickAt = Date.now();
  renderIndices(st.indices);
  const s = st.sentiment;
  $('sentiment').textContent = s
    ? `情绪：${s.level} · 涨停 ${s.limitUp} 家 · 炸板 ${s.broken} 家 · 炸板率 ${s.breakRate}%${s.frozen ? ' · ' + s.gateNote : ''}`
    : '情绪 —';
  const badge = $('modeBadge');
  if (st.mode === 'replay') { badge.hidden = false; badge.textContent = `回放 · 数据日期 ${st.dataDate}`; }
  else badge.hidden = true;
  updateDelay(st.delaySec, st.mode, st.lastQuoteAt);
  renderPreAuction(st);
  renderSignals(st.signals || [], st.dataDate, st.mode); renderCandidates(st.candidates || [], st); renderBScan(st); renderLadder(st.ladder || []);
}

function updateDelay(delaySec, mode, lastQuoteAt) {
  const el = $('delay');
  if (mode !== 'live') { el.textContent = `回放模式（非实时）· 数据 ${lastQuoteAt ? new Date(lastQuoteAt).toLocaleString() : '—'}`; el.className = 'meta'; return; }
  const d = delaySec == null ? Math.round((Date.now() - lastTickAt) / 1000) : delaySec;
  el.textContent = `数据延迟 ${d}s / 最后更新 ${lastQuoteAt ? new Date(lastQuoteAt).toLocaleTimeString() : '—'}`;
  el.className = 'meta' + (d > 10 ? ' badge warn' : '');
}

function applyQuotes(quotes) {
  lastTickAt = Date.now();
  for (const q of quotes || []) {
    const cell = priceCell.get(q.code);
    if (!cell) continue;
    const old = cell.price;
    cell.el.textContent = q.price;
    if (old != null && q.price !== old) {
      cell.el.classList.remove('flash-up', 'flash-down');
      void cell.el.offsetWidth;
      const up = q.price > old;
      cell.el.classList.add(up ? 'flash-up' : 'flash-down');
      setTimeout(() => cell.el.classList.remove('flash-up', 'flash-down'), 320);
      // 整行闪烁（同花顺式）：只闪现价格子看不见，行底色涨红跌绿闪一下
      const row = cell.el.closest('tr');
      if (row) {
        row.classList.remove('rowflash-up', 'rowflash-down');
        void row.offsetWidth;
        row.classList.add(up ? 'rowflash-up' : 'rowflash-down');
        setTimeout(() => row.classList.remove('rowflash-up', 'rowflash-down'), 650);
      }
    }
    cell.price = q.price;
    // 同步重算百分比格：信号行浮动%（对信号价）/ 候选行涨幅%（对昨收反推值）
    if (cell.pctEl) {
      let v = null;
      if (cell.signalPrice) v = (q.price / cell.signalPrice - 1) * 100;
      else if (cell.prevClose) v = (q.price / cell.prevClose - 1) * 100;
      if (v != null && Number.isFinite(v)) {
        const r = +v.toFixed(2);
        cell.pctEl.textContent = fmtPct(r);
        cell.pctEl.className = pctClass(r);
      }
    }
  }
}

// ① 首屏：服务端内嵌 boot 数据立即渲染
try {
  const bootEl = document.getElementById('boot');
  if (bootEl) renderState(JSON.parse(bootEl.textContent));
} catch { /* boot 缺失时等 SSE 快照 */ }

// ② SSE 增量
function connect() {
  const es = new EventSource('/api/stream');
  es.addEventListener('snapshot', (e) => renderState(JSON.parse(e.data)));
  es.addEventListener('quote', (e) => { applyQuotes(JSON.parse(e.data)); });
  es.addEventListener('signal', () => refresh());
  es.addEventListener('settle', () => refresh());
  es.addEventListener('exit_trigger', () => refresh());
  es.addEventListener('heartbeat', (e) => { const d = JSON.parse(e.data); updateDelay(d.delaySec, d.mode, new Date().toISOString()); });
  es.onerror = () => { /* EventSource 自动重连 */ };
}
async function refresh() {
  try { renderState(await (await fetch('/api/state')).json()); } catch { /* 下次心跳再试 */ }
}
connect();
