// 信号账本：append-only。SQLite + JSONL 双写。
// 铁律：signals / settlements 表禁止 UPDATE 与 DELETE —— 由数据库触发器强制，
// 应用层也不提供任何删除/修改方法。状态变化只靠追加 settlement / event 记录。
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export class Ledger {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.jsonlPath = path.join(dir, 'signals.jsonl');
    this.db = new DatabaseSync(path.join(dir, 'ledger.db'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS signals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        signal_date TEXT NOT NULL, signal_time TEXT NOT NULL,
        code TEXT NOT NULL, name TEXT NOT NULL, board TEXT NOT NULL,
        channel TEXT NOT NULL,            -- auction | intraday | tail
        signal_price REAL NOT NULL, score INTEGER NOT NULL,
        reason TEXT NOT NULL, demo INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(signal_date, code, channel)
      );
      CREATE TABLE IF NOT EXISTS settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        signal_id INTEGER NOT NULL UNIQUE REFERENCES signals(id),
        settle_date TEXT NOT NULL, exit_price REAL NOT NULL,
        exit_reason TEXT NOT NULL, ret_pct REAL NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS klines (
        code TEXT NOT NULL, date TEXT NOT NULL, open REAL, close REAL,
        high REAL, low REAL, volume REAL, PRIMARY KEY(code, date)
      );
      CREATE TRIGGER IF NOT EXISTS signals_no_update BEFORE UPDATE ON signals
        BEGIN SELECT RAISE(ABORT, 'signals are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS signals_no_delete BEFORE DELETE ON signals
        BEGIN SELECT RAISE(ABORT, 'signals are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS settlements_no_update BEFORE UPDATE ON settlements
        BEGIN SELECT RAISE(ABORT, 'settlements are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS settlements_no_delete BEFORE DELETE ON settlements
        BEGIN SELECT RAISE(ABORT, 'settlements are immutable'); END;
    `);
    this._insSignal = this.db.prepare(`INSERT OR IGNORE INTO signals
      (signal_date, signal_time, code, name, board, channel, signal_price, score, reason, demo, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    this._insSettle = this.db.prepare(`INSERT OR IGNORE INTO settlements
      (signal_id, settle_date, exit_price, exit_reason, ret_pct, created_at) VALUES (?,?,?,?,?,?)`);
    this._insEvent = this.db.prepare('INSERT INTO events (ts, kind, payload) VALUES (?,?,?)');
    this._insKline = this.db.prepare(`INSERT OR REPLACE INTO klines
      (code, date, open, close, high, low, volume) VALUES (?,?,?,?,?,?,?)`);
  }

  _appendJsonl(obj) {
    fs.appendFileSync(this.jsonlPath, JSON.stringify(obj) + '\n', 'utf8');
  }

  /** 追加一条信号。重复（同日同票同通道）返回 null —— 同票同通道一天只发一次。 */
  addSignal(sig) {
    const now = new Date().toISOString();
    const r = this._insSignal.run(sig.signal_date, sig.signal_time, sig.code, sig.name,
      sig.board, sig.channel, sig.signal_price, sig.score, sig.reason, sig.demo ? 1 : 0, now);
    if (r.changes === 0) return null;
    const row = { type: 'signal', id: Number(r.lastInsertRowid), ...sig, created_at: now };
    this._appendJsonl(row);
    this._insEvent.run(now, 'signal', JSON.stringify(row));
    return row;
  }

  /** 追加一条结算（T+1 出场）。信号本体永不改动。 */
  addSettlement(signalId, s) {
    const now = new Date().toISOString();
    const r = this._insSettle.run(signalId, s.settle_date, s.exit_price, s.exit_reason, s.ret_pct, now);
    if (r.changes === 0) return null;
    const row = { type: 'settle', signal_id: signalId, ...s, created_at: now };
    this._appendJsonl(row);
    this._insEvent.run(now, 'settle', JSON.stringify(row));
    return row;
  }

  listSignals({ date = null, limit = 500 } = {}) {
    const rows = date
      ? this.db.prepare(`SELECT s.*, st.exit_price, st.exit_reason, st.ret_pct, st.settle_date
          FROM signals s LEFT JOIN settlements st ON st.signal_id = s.id
          WHERE s.signal_date = ? ORDER BY s.id LIMIT ?`).all(date, limit)
      : this.db.prepare(`SELECT s.*, st.exit_price, st.exit_reason, st.ret_pct, st.settle_date
          FROM signals s LEFT JOIN settlements st ON st.signal_id = s.id
          ORDER BY s.id DESC LIMIT ?`).all(limit);
    return rows.map((r) => ({ ...r, settled: r.exit_price != null }));
  }

  pendingSignals() {
    return this.db.prepare(`SELECT s.* FROM signals s
      LEFT JOIN settlements st ON st.signal_id = s.id
      WHERE st.id IS NULL ORDER BY s.id`).all();
  }

  /** 追加一条盘中出场触发记录（events + JSONL 双写）。触发只追加不改写，结算仍由 settlements 落账。 */
  addExitTrigger(sig, t) {
    const now = new Date().toISOString();
    const row = { type: 'exit_trigger', signal_id: sig.id, code: sig.code, name: sig.name, ...t, created_at: now };
    this._appendJsonl(row);
    this._insEvent.run(now, 'exit_trigger', JSON.stringify(row));
    return row;
  }

  /** 追加一条展示分重算记录（events + JSONL 双写）：旧公式信号的现行公式展示分，
   *  输入是锁定时刻分时数据、事后不可复得，必须落账持久化，进程重启后直接回读，
   *  否则页面会回潮展示账本旧公式分（2026-12-07 收盘重启实测）。账本 score 本体不动。 */
  addDisplayScore(signalId, score) {
    const now = new Date().toISOString();
    const row = { type: 'display_score', signal_id: signalId, score, created_at: now };
    this._appendJsonl(row);
    this._insEvent.run(now, 'display_score', JSON.stringify(row));
    return row;
  }

  /** 全部展示分重算记录（按追加顺序，调用方取每信号最新一条） */
  listDisplayScores() {
    return this.db.prepare("SELECT payload FROM events WHERE kind = 'display_score' ORDER BY id").all()
      .map((r) => { try { return JSON.parse(r.payload); } catch { return null; } })
      .filter(Boolean);
  }

  /** 全部盘中出场触发记录（按追加顺序，调用方取每信号最新一条） */
  listExitTriggers() {
    return this.db.prepare("SELECT payload FROM events WHERE kind = 'exit_trigger' ORDER BY id").all()
      .map((r) => { try { return JSON.parse(r.payload); } catch { return null; } })
      .filter(Boolean);
  }

  // ── 日K缓存 ──
  cacheKlines(code, rows) {
    for (const k of rows) this._insKline.run(code, k.date, k.open, k.close, k.high, k.low, k.volume);
  }
  getKlines(code, limit = 300) {
    return this.db.prepare('SELECT * FROM klines WHERE code = ? ORDER BY date DESC LIMIT ?')
      .all(code, limit).reverse();
  }
  /** 只读：日K缓存里出现过的全部代码（规格说明2 回放接口需要，只查不写） */
  klineCodes() {
    return this.db.prepare('SELECT DISTINCT code FROM klines').all().map((r) => r.code);
  }
  klineFreshDate(code) {
    const r = this.db.prepare('SELECT MAX(date) d FROM klines WHERE code = ?').get(code);
    return r?.d || null;
  }

  /** 复盘统计：只统计已结算；demo（回放演示）与正式信号分开报 */
  stats() {
    const rows = this.db.prepare(`SELECT s.channel, s.score, s.demo, s.board, st.ret_pct
      FROM signals s JOIN settlements st ON st.signal_id = s.id`).all();
    const agg = (list) => {
      const n = list.length;
      const wins = list.filter((r) => r.ret_pct > 0);
      const losses = list.filter((r) => r.ret_pct <= 0);
      const avgWin = wins.length ? wins.reduce((a, r) => a + r.ret_pct, 0) / wins.length : 0;
      const avgLoss = losses.length ? losses.reduce((a, r) => a + r.ret_pct, 0) / losses.length : 0;
      return {
        n, winRate: n ? +(wins.length / n * 100).toFixed(1) : null,
        payoff: avgLoss < 0 ? +(avgWin / Math.abs(avgLoss)).toFixed(2) : null,
        expectancy: n ? +(list.reduce((a, r) => a + r.ret_pct, 0) / n).toFixed(2) : null,
        cumRet: n ? +list.reduce((a, r) => a + r.ret_pct, 0).toFixed(2) : null,
      };
    };
    const live = rows.filter((r) => !r.demo), demo = rows.filter((r) => r.demo);
    const byChannel = {}, byScore = {};
    for (const ch of ['auction', 'intraday', 'tail']) byChannel[ch] = agg(live.filter((r) => r.channel === ch));
    for (const [lo, hi] of [[0, 59], [60, 69], [70, 79], [80, 100]]) {
      byScore[`${lo}-${hi}`] = agg(live.filter((r) => r.score >= lo && r.score <= hi));
    }
    // 累计收益曲线（正式信号，按结算顺序）
    const curveRows = this.db.prepare(`SELECT st.ret_pct, st.settle_date FROM signals s
      JOIN settlements st ON st.signal_id = s.id WHERE s.demo = 0 ORDER BY st.id`).all();
    let acc = 0; const curve = curveRows.map((r) => ({ date: r.settle_date, cum: +(acc += r.ret_pct).toFixed(2) }));
    const totalSignals = this.db.prepare('SELECT COUNT(*) n FROM signals WHERE demo = 0').get().n;
    const totalDemo = this.db.prepare('SELECT COUNT(*) n FROM signals WHERE demo = 1').get().n;
    // 展示层拆分（2026-12-08 结算核查）：非主板信号用户无交易资格，不得混入可执行战绩。
    // live 总账保留全量口径，byBoard 供复盘页单列「可执行（主板）」与「不可买（非主板）」。
    const byBoard = {
      main: agg(live.filter((r) => r.board === '主板')),
      nonMain: agg(live.filter((r) => r.board !== '主板')),
    };
    const totalMain = this.db.prepare(`SELECT COUNT(*) n FROM signals WHERE demo = 0 AND board = '主板'`).get().n;
    return { live: agg(live), demo: agg(demo), byChannel, byScore, byBoard, curve, totalSignals, totalDemo, totalMain };
  }
}
