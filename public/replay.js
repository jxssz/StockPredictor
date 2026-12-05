// 回放控制台：日期选择 + 播放/暂停 + 倍速 + 时间轴拖动。
// 时钟 09:15(555)–15:00(900)；信号只在 signal_time 到达后出现（带一次浅色高亮）；
// 价格取当日分时（或日K四点降级序列）在当前时钟的最新价，变动时 300ms 变色。
const $ = (id) => document.getElementById(id);
const CH = { auction: '竞价预判', intraday: '盘中上车', tail: '尾盘预判' };
const START = 555, END = 900;

const pctClass = (v) => (v == null ? 'flat' : (v > 0 ? 'up' : (v < 0 ? 'down' : 'flat')));
const fmtPct = (v) => (v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2) + '%');
const fmtClock = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(Math.floor(min % 60)).padStart(2, '0')}`;
const timeToMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
const ptToMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(2, 4)); // '0930' -> 570

const R = {
  date: null, day: null, minutes: new Map(), // code -> {degraded, prevClose, points:[{min,price}]}
  clock: START, playing: false, speed: 10, timer: null, shown: new Set(),
};

function priceAt(code, clockMin) {
  const m = R.minutes.get(code);
  if (!m || !m.points.length) return null;
  let price = m.points[0].price;
  for (const p of m.points) { if (p.min <= clockMin) price = p.price; else break; }
  return price;
}
function pctAt(code, clockMin) {
  const m = R.minutes.get(code);
  const price = priceAt(code, clockMin);
  if (price == null || !m?.prevClose) return null;
  return +((price / m.prevClose - 1) * 100).toFixed(2);
}

function renderSentiment() {
  const s = R.day?.sentiment;
  $('rpApprox').textContent = R.day?.approx ? `历史日按账本日K缓存重构（覆盖 ${R.day.covered} 只），非全市场口径` : '';
  $('rpSentiment').innerHTML = s
    ? `情绪：<b>${s.level}</b> · 涨停 ${s.limitUp} 家 · 炸板 ${s.broken} 家 · 炸板率 ${s.breakRate}%${s.frozen ? ' · ' + s.gateNote : ''}`
    : '无数据';
}
function renderLadder() {
  const ladder = R.day?.ladder || [];
  $('rpLadder').innerHTML = ladder.length
    ? ladder.map((g) => `<div class="ladder-group"><div class="boards">${g.boards} 连板（${g.items.length} 只）</div>` +
      g.items.map((i) => `<span class="chip">${i.name} ${i.code} <span class="up">${fmtPct(i.pct)}</span></span>`).join('') + '</div>').join('')
    : '<div class="empty">该日无梯队数据。</div>';
}
function renderCandidates() {
  const list = R.day?.candidates || [];
  if (!list.length) { $('rpCandidates').innerHTML = '<div class="empty">该日无候选。</div>'; return; }
  const rows = list.map((c) => {
    const p = priceAt(c.code, R.clock) ?? c.price;
    const pct = pctAt(c.code, R.clock) ?? c.pct;
    return `<tr><td class="l">${c.code}</td><td class="l">${c.name}</td><td class="l">${c.board}</td>
      <td data-rp-price="${c.code}">${p}</td><td class="${pctClass(pct)}">${fmtPct(pct)}</td>
      <td class="trigger">${c.trigger}</td></tr>`;
  }).join('');
  $('rpCandidates').innerHTML = `<div class="tbl-wrap"><table><thead><tr><th class="l">代码</th><th class="l">名称</th><th class="l">板块</th>
    <th>当时价</th><th>当时涨幅</th><th class="l">等什么触发条件</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
function renderSignals(newCodes = new Set()) {
  const all = R.day?.signals || [];
  const visible = all.filter((s) => timeToMin(s.signal_time) <= R.clock);
  if (!all.length) { $('rpSignals').innerHTML = '<div class="empty">该日账本无信号记录。</div>'; return; }
  if (!visible.length) { $('rpSignals').innerHTML = `<div class="empty">信号尚未出现（第一条 ${all[0].signal_time}），继续播放或拖动时间轴。</div>`; return; }
  const rows = visible.map((s) => {
    const atMin = timeToMin(s.signal_time);
    const pAt = priceAt(s.code, atMin);
    const pct = pctAt(s.code, atMin);
    const status = s.settled ? `已结算 ${s.exit_reason} ${fmtPct(s.ret_pct)}（${s.settle_date}）` : '未结算（缺 T+1 数据）';
    const just = newCodes.has(s.code + s.signal_time) ? ' just-in' : '';
    return `<tr class="sig-row${just}">
      <td>${s.signal_time}</td><td class="l">${s.code}</td><td class="l">${s.name}${s.demo ? ' <span class="badge replay">回放演示</span>' : ''}</td>
      <td class="l">${s.board}</td><td class="l">${CH[s.channel] || s.channel}</td>
      <td>${s.signal_price}</td><td>${pAt ?? '—'}</td>
      <td class="${pctClass(pct)}">${fmtPct(pct)}</td><td>${s.score}</td>
      <td class="l">${status}</td><td class="l small">${s.reason}</td></tr>`;
  }).join('');
  $('rpSignals').innerHTML = `<div class="tbl-wrap"><table><thead><tr>
    <th>信号时间</th><th class="l">代码</th><th class="l">名称</th><th class="l">板块</th><th class="l">通道</th>
    <th>信号价</th><th>出现时价</th><th>出现时涨幅</th><th>分数</th><th class="l">T+1 结算</th><th class="l">信号理由</th>
    </tr></thead><tbody>${rows}</tbody></table></div>`;
}

function renderClock() {
  $('rpClock').textContent = fmtClock(R.clock);
  $('rpTimeline').value = Math.floor(R.clock);
  // 找出本帧新出现的信号（浅色高亮一次）
  const fresh = new Set();
  for (const s of R.day?.signals || []) {
    const key = s.code + s.signal_time;
    if (timeToMin(s.signal_time) <= R.clock && !R.shown.has(key)) { R.shown.add(key); fresh.add(key); }
  }
  renderSignals(fresh);
  renderCandidates();
  if (fresh.size) setTimeout(() => renderSignals(), 1300);
}

function setPlaying(on) {
  R.playing = on;
  $('rpPlay').textContent = on ? '暂停' : '播放';
  clearInterval(R.timer);
  if (on) {
    R.timer = setInterval(() => {
      R.clock += R.speed * 0.25; // 250ms 一帧：1x=1分钟/秒，10x=10分钟/秒，60x=60分钟/秒
      if (R.clock >= END) { R.clock = END; setPlaying(false); }
      renderClock();
    }, 250);
  }
}

async function loadDate(date) {
  setPlaying(false);
  R.date = date; R.clock = START; R.shown = new Set(); R.minutes = new Map();
  $('rpNote').textContent = '加载中…';
  $('rpSignals').innerHTML = '<span class="skel w40"></span>';
  const day = await (await fetch(`/api/replay?date=${date}`)).json();
  if (day.error) { $('rpNote').textContent = day.error; return; }
  R.day = day;
  renderSentiment(); renderLadder();
  // 分时：信号票 + 候选票
  const codes = [...new Set([...(day.signals || []).map((s) => s.code), ...(day.candidates || []).map((c) => c.code)])].slice(0, 40);
  if (codes.length) {
    try {
      const mj = await (await fetch(`/api/replay/minutes?date=${date}&codes=${codes.join(',')}`)).json();
      for (const it of mj.items || []) {
        R.minutes.set(it.code, {
          degraded: it.degraded, prevClose: it.prevClose,
          points: (it.points || []).map((p) => ({ min: ptToMin(p.time), price: p.price })).sort((a, b) => a.min - b.min),
        });
      }
      $('rpNote').textContent = mj.degraded ? '分时数据不可用，按日K回放（开/高/低/收四点模拟）' : '';
    } catch { $('rpNote').textContent = '分时加载失败，价格列不可用'; }
  } else $('rpNote').textContent = '';
  renderClock();
}

(async function init() {
  const { dates } = await (await fetch('/api/replay/dates')).json();
  const sel = $('rpDate');
  if (!dates.length) { sel.innerHTML = '<option>无可用日期</option>'; $('rpPlay').disabled = true; return; }
  sel.innerHTML = dates.map((d) => `<option value="${d}">${d}</option>`).join('');
  const want = new URLSearchParams(location.search).get('date');
  sel.value = dates.includes(want) ? want : dates[0];
  sel.onchange = () => loadDate(sel.value);
  $('rpPlay').onclick = () => { if (R.clock >= END) { R.clock = START; R.shown = new Set(); } setPlaying(!R.playing); };
  $('rpSpeed').onchange = (e) => { R.speed = Number(e.target.value); };
  $('rpTimeline').addEventListener('input', (e) => { R.clock = Number(e.target.value); renderClock(); });
  loadDate(sel.value);
})();
