/**
 * 本地存储层（node:sqlite，Node >= 22.5 内置；不可用时回退为内存实现）。
 *
 * 只持久化：房间、会话、文本片段、控制审计日志。
 * 结构上**没有任何音频列 / 音频表 / 音频路径**。
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  controller_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  asr_engine TEXT
);
CREATE TABLE IF NOT EXISTS fragments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  segment_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  ts INTEGER NOT NULL,
  is_final INTEGER NOT NULL,
  speaker TEXT
);
CREATE INDEX IF NOT EXISTS idx_fragments_room_seq ON fragments(room_id, session_id, seq);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  room_id TEXT,
  role TEXT,
  action TEXT NOT NULL,
  detail TEXT
);
`;

export class MemoryStore {
  constructor() {
    this.rooms = new Map();
    this.sessions = new Map();
    this.fragments = [];
    this.audits = [];
    this._fragId = 0;
  }

  saveRoom(room) {
    this.rooms.set(room.id, { ...room });
  }

  getRoomById(id) {
    const r = this.rooms.get(id);
    return r ? { ...r } : null;
  }

  getRoomByCode(code) {
    for (const r of this.rooms.values()) {
      if (r.code === code && !r.revoked) return { ...r };
    }
    return null;
  }

  rotateRoomCode(id, code) {
    const r = this.rooms.get(id);
    if (!r) return false;
    r.code = code;
    return true;
  }

  saveSession(session) {
    const prev = this.sessions.get(session.id);
    this.sessions.set(session.id, { ...(prev ?? {}), ...session });
  }

  getSession(id) {
    const s = this.sessions.get(id);
    return s ? { ...s } : null;
  }

  addFragment(frag) {
    this._fragId += 1;
    const row = { ...frag, id: this._fragId };
    this.fragments.push(row);
    return row;
  }

  listFragments(roomId, { sessionId } = {}) {
    return this.fragments
      .filter((f) => f.room_id === roomId && (!sessionId || f.session_id === sessionId))
      .sort((a, b) => a.id - b.id)
      .map((f) => ({ ...f }));
  }

  countFragments(roomId) {
    return this.fragments.filter((f) => f.room_id === roomId).length;
  }

  addAudit(entry) {
    this.audits.push({ ...entry, id: this.audits.length + 1 });
  }

  close() {}
}

export class SqliteStore {
  constructor(file) {
    if (file !== ':memory:') {
      try {
        mkdirSync(dirname(file), { recursive: true });
      } catch {
        /* ignore */
      }
    }
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
  }

  saveRoom(room) {
    this.db
      .prepare(
        `INSERT INTO rooms (id, code, controller_token, created_at, expires_at, revoked)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET code=excluded.code, controller_token=excluded.controller_token,
         expires_at=excluded.expires_at, revoked=excluded.revoked`,
      )
      .run(
        room.id,
        room.code,
        room.controller_token,
        room.created_at,
        room.expires_at ?? null,
        room.revoked ? 1 : 0,
      );
  }

  getRoomById(id) {
    return this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) ?? null;
  }

  getRoomByCode(code) {
    return this.db.prepare('SELECT * FROM rooms WHERE code = ? AND revoked = 0').get(code) ?? null;
  }

  rotateRoomCode(id, code) {
    const r = this.db.prepare('UPDATE rooms SET code = ? WHERE id = ?').run(code, id);
    return r.changes > 0;
  }

  saveSession(session) {
    this.db
      .prepare(
        `INSERT INTO sessions (id, room_id, created_at, updated_at, asr_engine) VALUES (?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, asr_engine=excluded.asr_engine`,
      )
      .run(
        session.id,
        session.room_id,
        session.created_at ?? Date.now(),
        session.updated_at ?? Date.now(),
        session.asr_engine ?? null,
      );
  }

  getSession(id) {
    return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) ?? null;
  }

  addFragment(frag) {
    this.db
      .prepare(
        `INSERT INTO fragments (room_id, session_id, segment_id, seq, text, ts, is_final, speaker)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        frag.room_id,
        frag.session_id,
        frag.segment_id,
        frag.seq,
        frag.text,
        frag.ts,
        frag.is_final ? 1 : 0,
        frag.speaker ?? null,
      );
    return frag;
  }

  listFragments(roomId, { sessionId } = {}) {
    const rows = sessionId
      ? this.db
          .prepare('SELECT * FROM fragments WHERE room_id = ? AND session_id = ? ORDER BY id ASC')
          .all(roomId, sessionId)
      : this.db.prepare('SELECT * FROM fragments WHERE room_id = ? ORDER BY id ASC').all(roomId);
    return rows.map((r) => ({ ...r }));
  }

  countFragments(roomId) {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM fragments WHERE room_id = ?').get(roomId);
    return Number(row?.c ?? 0);
  }

  addAudit(entry) {
    this.db
      .prepare('INSERT INTO audit (ts, room_id, role, action, detail) VALUES (?,?,?,?,?)')
      .run(entry.ts, entry.room_id ?? null, entry.role ?? null, entry.action, entry.detail ?? null);
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

/** 优先 sqlite，其次内存（测试里可用 :memory: 或 forceMemory） */
export function createStore({ file = 'data/localscribe.db', forceMemory = false } = {}) {
  if (!forceMemory && DatabaseSync && file) {
    try {
      return new SqliteStore(file);
    } catch (err) {
      console.error('[store] sqlite unavailable, falling back to memory:', err.message);
    }
  }
  return new MemoryStore();
}
