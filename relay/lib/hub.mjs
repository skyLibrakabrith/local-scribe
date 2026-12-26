/**
 * 房间 / 连接 / 控制与文本转发的核心逻辑。
 *
 * 硬约束在本文件中的体现：
 *  - 只处理 text_* / status / heartbeat / control_* / recorder_state / control_ack；
 *  - `onBinaryFrame` 钩子只做计数与丢弃，不存在任何把字节转发的分支；
 *  - 控制指令必须令牌校验通过，否则返回 control_ack accepted=false + reason。
 */
import { EventEmitter } from 'node:events';
import {
  PROTOCOL_VERSION,
  ROLE,
  SERVER_MSG,
  CLIENT_MSG,
  CONTROL_ACTIONS,
  isValidState,
  validateTextFragment,
  validateControlMessage,
  parseMessage,
} from '../../shared/protocol.mjs';

const CONTROL_REASONS = {
  state_conflict: 'recorder_state_conflict',
  unauthorized: 'controller_unauthorized',
  no_recorder: 'recorder_offline',
  timeout: 'recorder_no_response',
  local_rejected: 'rejected_by_recorder',
};

export class Hub extends EventEmitter {
  constructor({
    store,
    retentionMs = 20 * 60 * 1000,
    historyLimit = 500,
    ackTimeoutMs = 5000,
    heartbeatMs = 15000,
    allowAutoStart = true,
  }) {
    super();
    this.store = store;
    this.retentionMs = retentionMs;
    this.historyLimit = historyLimit;
    this.ackTimeoutMs = ackTimeoutMs;
    this.heartbeatMs = heartbeatMs;
    this.allowAutoStart = allowAutoStart;

    /** roomId -> { rooms:Set<conn>, recorder:conn|null, state, sessionId, segmentId, lastSeq, queue:Map<controlId, {...}> } */
    this.rooms = new Map();
    this.stats = { binaryFrames: 0, binaryBytes: 0, controls: 0, rejects: 0 };
    this._heartbeatTimer = setInterval(() => this.broadcastHeartbeat(), heartbeatMs);
    this._heartbeatTimer.unref?.();
    this._gcTimer = setInterval(() => this.gcExpiredRooms(), 60_000);
    this._gcTimer.unref?.();
  }

  roomState(roomId) {
    let r = this.rooms.get(roomId);
    if (!r) {
      r = {
        conns: new Set(),
        recorder: null,
        state: 'idle',
        sessionId: null,
        segmentId: null,
        lastSeq: 0,
        pending: new Map(),
      };
      this.rooms.set(roomId, r);
    }
    return r;
  }

  /* ---------------- 房间管理 ---------------- */

  createRoom({ ttlMs = 24 * 3600 * 1000 } = {}) {
    const id = `rm_${randomToken(12)}`;
    const code = randomCode();
    const controllerToken = randomToken(24);
    const now = Date.now();
    const room = {
      id,
      code,
      controller_token: controllerToken,
      created_at: now,
      expires_at: now + ttlMs,
      revoked: 0,
    };
    this.store.saveRoom(room);
    this.audit({ room_id: id, action: 'room_created', detail: JSON.stringify({ code }) });
    return { roomId: id, roomCode: code, controllerToken, expiresAt: room.expires_at };
  }

  findRoomByCode(code) {
    const room = this.store.getRoomByCode(code);
    if (!room) return null;
    if (room.expires_at && room.expires_at < Date.now()) return null;
    return room;
  }

  findRoomById(id) {
    const room = this.store.getRoomById(id);
    if (!room) return null;
    if (room.revoked) return null;
    if (room.expires_at && room.expires_at < Date.now()) return null;
    return room;
  }

  rotateRoomCode(roomId) {
    const room = this.findRoomById(roomId);
    if (!room) return null;
    const code = randomCode();
    this.store.rotateRoomCode(roomId, code);
    return { roomId, roomCode: code };
  }

  gcExpiredRooms() {
    const now = Date.now();
    for (const [id, r] of this.rooms) {
      if (r.conns.size === 0 && r.pending.size === 0) this.rooms.delete(id);
    }
    void now;
  }

  /* ---------------- 连接生命周期 ---------------- */

  /**
   * @param {{roomId:string, role:string, token?:string, device?:string, send:(obj:any)=>void, close:(code?:number, reason?:string)=>void, label?:string}} conn
   */
  attach(conn) {
    const room = this.findRoomById(conn.roomId);
    if (!room) return null;
    const rs = this.roomState(conn.roomId);
    rs.conns.add(conn);
    conn.room = room;

    if (conn.role === ROLE.RECORDER) {
      const replaced = rs.recorder && rs.recorder !== conn ? rs.recorder : null;
      rs.recorder = conn;
      if (replaced) {
        try {
          replaced.send({
            type: SERVER_MSG.ERROR,
            code: 'recorder_replaced',
            message: 'another recorder took over this room',
          });
          replaced.close(4000, 'replaced');
        } catch {
          /* ignore */
        }
        rs.conns.delete(replaced);
      }
    }

    conn.send({
      type: SERVER_MSG.WELCOME,
      protocolVersion: PROTOCOL_VERSION,
      roomId: conn.roomId,
      roomCode: room.code,
      role: conn.role,
      heartbeatMs: this.heartbeatMs,
      historyLimit: this.historyLimit,
      serverTime: Date.now(),
    });

    // 新连接（尤其是查看端 / 控制端）立刻拿到当前状态
    conn.send(this.statusPayload(conn.roomId));

    // 补发历史，让查看端立刻看到全文
    this.sendHistory(conn, {});

    this.emit('attach', { roomId: conn.roomId, role: conn.role, device: conn.device });
    return conn;
  }

  detach(conn) {
    const rs = this.rooms.get(conn.roomId);
    if (!rs) return;
    rs.conns.delete(conn);
    if (rs.recorder === conn) {
      rs.recorder = null;
      // 录音端离线：状态置为 reconnecting，控制端/查看端能看到
      if (rs.state !== 'stopped' && rs.state !== 'idle') {
        rs.state = 'reconnecting';
        this.broadcastStatus(conn.roomId, { recorderOnline: false });
      } else {
        this.broadcastStatus(conn.roomId, { recorderOnline: false });
      }
      this.audit({ room_id: conn.roomId, action: 'recorder_disconnected' });
    }
    if (rs.conns.size === 0) {
      // 保留状态机信息（用于重连后状态恢复），但清理空的 pending
      this.emit('room_idle', { roomId: conn.roomId });
    }
  }

  /* ---------------- 广播 / 补发 ---------------- */

  broadcast(roomId, msg, { except, roleFilter } = {}) {
    const rs = this.rooms.get(roomId);
    if (!rs) return 0;
    let n = 0;
    for (const c of rs.conns) {
      if (c === except) continue;
      if (roleFilter && c.role !== roleFilter) continue;
      try {
        c.send(msg);
        n += 1;
      } catch {
        /* 单个连接失败不影响其它连接 */
      }
    }
    return n;
  }

  statusPayload(roomId, override = {}) {
    const rs = this.rooms.get(roomId);
    return {
      type: SERVER_MSG.STATUS,
      roomId,
      recorderOnline: Boolean(rs?.recorder) && !rs.recorder.closed,
      recorderState: rs?.state ?? 'idle',
      sessionId: rs?.sessionId ?? null,
      segmentId: rs?.segmentId ?? null,
      lastSeq: rs?.lastSeq ?? 0,
      asrEngine: rs?.asrEngine ?? null,
      textFragments: this.store.countFragments(roomId),
      lastUpdate: rs?.lastUpdate ?? null,
      ...override,
    };
  }

  broadcastStatus(roomId, override) {
    const rs = this.rooms.get(roomId);
    if (rs) rs.lastUpdate = Date.now();
    this.broadcast(roomId, this.statusPayload(roomId, override));
  }

  sendHistory(conn, { sessionId } = {}) {
    const rows = this.store.listFragments(conn.roomId, { sessionId });
    const fragments = rows.slice(-this.historyLimit).map(toFragment);
    conn.send({
      type: SERVER_MSG.HISTORY_SYNC,
      roomId: conn.roomId,
      sessionId: sessionId ?? null,
      fromSeq: fragments.length ? fragments[0].seq : 0,
      total: rows.length,
      fragments,
    });
    return fragments;
  }

  broadcastHeartbeat() {
    const now = Date.now();
    for (const [roomId, rs] of this.rooms) {
      const payload = {
        type: SERVER_MSG.HEARTBEAT,
        roomId,
        serverTime: now,
        recorderOnline: Boolean(rs.recorder) && !rs.recorder.closed,
        recorderState: rs.state,
        viewers: [...rs.conns].filter((c) => c.role === ROLE.VIEWER).length,
        controllers: [...rs.conns].filter((c) => c.role === ROLE.CONTROLLER).length,
      };
      this.broadcast(roomId, payload);
    }
  }

  /* ---------------- 文本处理 ---------------- */

  /**
   * 处理录音端上报的文本片段。校验失败返回 {ok:false, reason}。
   */
  handleText(conn, msg) {
    if (conn.role !== ROLE.RECORDER) {
      this.reject(conn, 'text_from_non_recorder');
      return { ok: false, reason: 'text_from_non_recorder' };
    }
    const err = validateTextFragment(msg);
    if (err) {
      this.reject(conn, err);
      return { ok: false, reason: err };
    }
    if (!this.findRoomById(conn.roomId)) {
      return { ok: false, reason: 'room_not_found' };
    }

    const rs = this.roomState(conn.roomId);
    const row = {
      room_id: conn.roomId,
      session_id: msg.sessionId,
      segment_id: msg.segmentId,
      seq: msg.seq,
      text: msg.text,
      ts: msg.timestamp,
      is_final: msg.isFinal ? 1 : 0,
      speaker: typeof msg.speaker === 'string' ? msg.speaker : null,
    };
    this.store.addFragment(row);

    // 保存会话（首次出现时创建）
    if (!this.store.getSession(msg.sessionId)) {
      this.store.saveSession({
        id: msg.sessionId,
        room_id: conn.roomId,
        created_at: Date.now(),
        updated_at: Date.now(),
        asr_engine: rs.asrEngine ?? null,
      });
    } else {
      this.store.saveSession({
        id: msg.sessionId,
        room_id: conn.roomId,
        created_at: this.store.getSession(msg.sessionId).created_at,
        updated_at: Date.now(),
        asr_engine: rs.asrEngine ?? null,
      });
    }

    rs.sessionId = msg.sessionId;
    rs.segmentId = msg.segmentId;
    rs.lastSeq = Math.max(rs.lastSeq, msg.seq);
    rs.lastUpdate = Date.now();

    const out = {
      ...toFragment(row),
      type: msg.type, // 保留原始类型（text_partial / text_final）
      roomId: conn.roomId,
    };
    // 转发给所有查看端与控制端（不回发给录音端自己）
    this.broadcast(conn.roomId, out, { except: conn, roleFilter: undefined });
    return { ok: true, fragment: out };
  }

  /* ---------------- 控制指令 ---------------- */

  /**
   * 处理控制端发来的 control_* 消息。
   * 校验顺序：消息完整 -> 房间存在 -> 令牌 -> 状态机 -> 录音端在线。
   */
  handleControl(conn, msg) {
    this.stats.controls += 1;

    // 允许控制端使用简短别名（start/pause/resume/stop），内部统一成 control_*
    const ALIAS = { start: 'control_start', stop: 'control_stop' };
    if (msg && ALIAS[msg.type]) {
      conn.send({
        type: SERVER_MSG.ERROR,
        code: 'deprecated_type',
        message: `请使用 ${ALIAS[msg.type]} 而不是 ${msg.type}`,
      });
      msg = { ...msg, type: ALIAS[msg.type] };
    }

    const err = validateControlMessage(msg);
    if (err) {
      return this.ackControl(conn, msg, false, `invalid_message:${err}`);
    }
    if (conn.role !== ROLE.CONTROLLER) {
      this.stats.rejects += 1;
      return this.ackControl(conn, msg, false, 'controller_unauthorized');
    }
    const room = this.findRoomById(conn.roomId);
    if (!room || room.id !== msg.roomId) {
      return this.ackControl(conn, msg, false, 'room_not_found');
    }
    if (!timingSafeEqual(msg.token, room.controller_token)) {
      this.stats.rejects += 1;
      this.audit({
        room_id: conn.roomId,
        role: conn.role,
        action: 'control_rejected',
        detail: JSON.stringify({ controlId: msg.controlId, reason: 'controller_unauthorized' }),
      });
      return this.ackControl(conn, msg, false, 'controller_unauthorized');
    }

    const rs = this.roomState(conn.roomId);
    const action = CONTROL_ACTIONS[msg.type];
    const conflict = this.checkStateTransition(rs.state, action);
    if (conflict) {
      return this.ackControl(conn, msg, false, conflict);
    }
    if (!rs.recorder || rs.recorder.closed || !this.allowAutoStart && rs.state === 'idle' && action !== 'start') {
      return this.ackControl(conn, msg, false, CONTROL_REASONS.no_recorder);
    }

    const controlId = msg.controlId;
    const forward = {
      type: SERVER_MSG.CONTROL,
      controlId,
      roomId: conn.roomId,
      action,
      // 控制端显式带上的 sessionId 优先：这样「续录」才能落到同一个会话
      sessionId: msg.sessionId ?? rs.sessionId ?? null,
      segmentId: rs.segmentId ?? null,
      requestedBy: msg.requestedBy ?? conn.device ?? conn.role,
      timestamp: msg.timestamp,
    };

    const timer = setTimeout(() => {
      const pending = rs.pending.get(controlId);
      if (!pending) return;
      rs.pending.delete(controlId);
      this.ackControl(conn, msg, false, CONTROL_REASONS.timeout);
      this.broadcast(conn.roomId, {
        type: SERVER_MSG.ERROR,
        code: 'control_timeout',
        controlId,
        message: '录音端未响应（超时）',
      });
    }, this.ackTimeoutMs);
    timer.unref?.();

    rs.pending.set(controlId, { timer, from: conn, msg });
    try {
      rs.recorder.send(forward);
    } catch {
      clearTimeout(timer);
      rs.pending.delete(controlId);
      return this.ackControl(conn, msg, false, CONTROL_REASONS.no_recorder);
    }
    this.audit({
      room_id: conn.roomId,
      role: conn.role,
      action: 'control_forwarded',
      detail: JSON.stringify({ controlId, action }),
    });
    return { ok: true, forwarded: true, controlId };
  }

  /**
   * 状态机校验（只有开始与结束）：返回冲突原因或 null
   *   idle    -> start -> recording（新建 sessionId + segmentId）
   *   stopped -> start -> recording（续录：沿用 sessionId，新建 segmentId）
   *   recording -> stop -> stopped（只停采集与 ASR，文本保留）
   */
  checkStateTransition(state, action) {
    switch (action) {
      case 'start':
        if (state === 'recording') return CONTROL_REASONS.state_conflict;
        return null; // idle / stopped / error -> 允许（stopped 表示续录）
      case 'stop':
        if (state !== 'recording') return CONTROL_REASONS.state_conflict;
        return null;
      default:
        return 'unknown_action';
    }
  }

  /** 录音端回执 */
  handleControlAck(conn, msg) {
    if (conn.role !== ROLE.RECORDER) return { ok: false, reason: 'ack_from_non_recorder' };
    const rs = this.roomState(conn.roomId);
    const pending = rs.pending.get(msg.controlId);
    if (!pending) return { ok: false, reason: 'unknown_control' };
    clearTimeout(pending.timer);
    rs.pending.delete(msg.controlId);

    const ack = {
      type: SERVER_MSG.CONTROL_ACK,
      roomId: conn.roomId,
      controlId: msg.controlId,
      accepted: Boolean(msg.accepted),
      reason: msg.reason ?? (msg.accepted ? null : 'rejected_by_recorder'),
      recorderState: msg.recorderState ?? rs.state,
      sessionId: msg.sessionId ?? rs.sessionId,
      segmentId: msg.segmentId ?? rs.segmentId,
      timestamp: Date.now(),
    };
    if (pending.from) {
      try {
        pending.from.send(ack);
      } catch {
        /* ignore */
      }
    }
    // 审计所有拒绝
    if (!ack.accepted) this.stats.rejects += 1;
    this.audit({
      room_id: conn.roomId,
      role: 'recorder',
      action: ack.accepted ? 'control_ack_accepted' : 'control_ack_rejected',
      detail: JSON.stringify({ controlId: msg.controlId, reason: ack.reason }),
    });
    return { ok: true, ack };
  }

  /** 录音端上报状态 */
  handleRecorderState(conn, msg) {
    if (conn.role !== ROLE.RECORDER) return { ok: false, reason: 'state_from_non_recorder' };
    const rs = this.roomState(conn.roomId);
    if (isValidState(msg.recorderState)) rs.state = msg.recorderState;
    if (typeof msg.sessionId === 'string') rs.sessionId = msg.sessionId;
    if (typeof msg.segmentId === 'string') rs.segmentId = msg.segmentId;
    if (Number.isInteger(msg.lastSeq)) rs.lastSeq = Math.max(rs.lastSeq, msg.lastSeq);
    if (typeof msg.asrEngine === 'string') rs.asrEngine = msg.asrEngine;
    if (msg.sessionId && !this.store.getSession(msg.sessionId)) {
      this.store.saveSession({
        id: msg.sessionId,
        room_id: conn.roomId,
        created_at: Date.now(),
        updated_at: Date.now(),
        asr_engine: rs.asrEngine ?? null,
      });
    }
    const payload = this.statusPayload(conn.roomId, {
      recorderOnline: true,
      asrEngine: msg.asrEngine ?? rs.asrEngine ?? null,
    });
    this.broadcast(conn.roomId, payload);
    this.audit({
      room_id: conn.roomId,
      role: 'recorder',
      action: 'recorder_state',
      detail: JSON.stringify({
        recorderState: rs.state,
        sessionId: rs.sessionId,
        segmentId: rs.segmentId,
        lastSeq: rs.lastSeq,
      }),
    });
    return { ok: true, state: payload };
  }

  handleStatus(conn, msg) {
    if (conn.role !== ROLE.RECORDER) return { ok: false, reason: 'status_from_non_recorder' };
    const rs = this.roomState(conn.roomId);
    if (typeof msg.asrEngine === 'string') rs.asrEngine = msg.asrEngine;
    if (isValidState(msg.recorderState)) rs.state = msg.recorderState;
    this.broadcastStatus(conn.roomId, { recorderOnline: true, asrEngine: rs.asrEngine });
    return { ok: true };
  }

  ackControl(conn, msg, accepted, reason) {
    const ack = {
      type: SERVER_MSG.CONTROL_ACK,
      roomId: conn.roomId,
      controlId: msg.controlId ?? null,
      accepted,
      reason,
      recorderState: this.roomState(conn.roomId).state,
      sessionId: this.roomState(conn.roomId).sessionId,
      segmentId: this.roomState(conn.roomId).segmentId,
      timestamp: Date.now(),
    };
    try {
      conn.send(ack);
    } catch {
      /* ignore */
    }
    this.audit({
      room_id: conn.roomId,
      role: conn.role,
      action: accepted ? 'control_accepted' : 'control_rejected',
      detail: JSON.stringify({ controlId: msg.controlId ?? null, reason }),
    });
    return { ok: accepted, ack };
  }

  reject(conn, reason) {
    this.stats.rejects += 1;
    try {
      conn.send({ type: SERVER_MSG.ERROR, code: 'rejected', reason, message: reason });
    } catch {
      /* ignore */
    }
  }

  /** 记录二进制帧（音频）到达：只计数并告警，绝不转发 */
  noteBinaryFrame(roomId, len) {
    this.stats.binaryFrames += 1;
    this.stats.binaryBytes += len;
    this.audit({
      room_id: roomId,
      action: 'binary_frame_dropped',
      detail: JSON.stringify({ bytes: len }),
    });
    this.emit('binary_dropped', { roomId, bytes: len });
  }

  audit(entry) {
    try {
      this.store.addAudit({ ts: Date.now(), ...entry });
    } catch {
      /* 审计失败不影响主流程 */
    }
  }

  /** 统一入口：把一条解析好的消息分发出去 */
  handleMessage(conn, msg) {
    switch (msg.type) {
      case CLIENT_MSG.TEXT_PARTIAL:
      case CLIENT_MSG.TEXT_FINAL:
        return this.handleText(conn, msg);
      case CLIENT_MSG.CONTROL_START:
      case CLIENT_MSG.CONTROL_PAUSE:
      case CLIENT_MSG.CONTROL_RESUME:
      case CLIENT_MSG.CONTROL_STOP:
        return this.handleControl(conn, msg);
      case CLIENT_MSG.CONTROL_ACK:
        return this.handleControlAck(conn, msg);
      case CLIENT_MSG.RECORDER_STATE:
        return this.handleRecorderState(conn, msg);
      case CLIENT_MSG.STATUS:
        return this.handleStatus(conn, msg);
      case CLIENT_MSG.HEARTBEAT:
        conn.send({ type: SERVER_MSG.HEARTBEAT, roomId: conn.roomId, serverTime: Date.now() });
        return { ok: true };
      case CLIENT_MSG.HISTORY_REQUEST: {
        const fragments = this.sendHistory(conn, { sessionId: msg.sessionId });
        return { ok: true, fragments };
      }
      default:
        this.reject(conn, `unknown_message_type:${msg.type}`);
        return { ok: false, reason: 'unknown_type' };
    }
  }

  /** 解析并分发原始文本帧 */
  handleRawText(conn, raw) {
    const msg = parseMessage(raw);
    if (!msg) {
      this.reject(conn, 'invalid_json');
      return { ok: false, reason: 'invalid_json' };
    }
    // 收到 hello：允许客户端确认身份
    if (msg.type === CLIENT_MSG.HELLO) {
      conn.send({
        type: SERVER_MSG.WELCOME,
        protocolVersion: PROTOCOL_VERSION,
        roomId: conn.roomId,
        role: conn.role,
        serverTime: Date.now(),
      });
      return { ok: true };
    }
    return this.handleMessage(conn, msg);
  }

  close() {
    clearInterval(this._heartbeatTimer);
    clearInterval(this._gcTimer);
  }
}

function toFragment(row) {
  return {
    sessionId: row.session_id,
    segmentId: row.segment_id,
    seq: row.seq,
    text: row.text,
    timestamp: row.ts,
    isFinal: Boolean(row.is_final),
    speaker: row.speaker ?? null,
  };
}

function randomToken(bytes) {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 1) buf[i] = Math.floor(Math.random() * 256);
  return buf.toString('hex');
}

/** 便于口头传播的房间码：6 位大写字母数字，排除易混淆字符 */
function randomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i += 1) {
    s += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return s;
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
