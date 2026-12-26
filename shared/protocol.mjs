/**
 * LocalScribe 协议常量与消息校验（服务端 / 录音端 / 测试共用）
 *
 * 铁律（硬约束）：本协议里**没有音频**。
 * 只允许出现：文本片段、控制消息、会话状态、心跳。
 * 任何音频二进制帧（WS opcode 0x2 / BINARY）都会被中继层直接丢弃并记日志。
 */

export const PROTOCOL_VERSION = '1.0';

/** 角色 */
export const ROLE = {
  RECORDER: 'recorder',
  CONTROLLER: 'controller',
  VIEWER: 'viewer',
};

/**
 * 录音端状态机（无 paused）：
 *   idle -> recording -> stopped
 *   stopped -> recording 表示续录（沿用 sessionId，新建 segmentId）
 *   任意 -> error
 */
export const RECORDER_STATE = {
  IDLE: 'idle',
  RECORDING: 'recording',
  STOPPED: 'stopped',
  ERROR: 'error',
  RECONNECTING: 'reconnecting',
};

export const RECORDER_STATES = Object.values(RECORDER_STATE);

/** 控制指令 -> 动作（只有开始与结束两种，续录通过 stopped 下再次 start 实现） */
export const CONTROL_ACTIONS = {
  control_start: 'start',
  control_stop: 'stop',
};

/** 服务端 -> 客户端 消息类型 */
export const SERVER_MSG = {
  WELCOME: 'welcome',
  TEXT_PARTIAL: 'text_partial',
  TEXT_FINAL: 'text_final',
  STATUS: 'status',
  HEARTBEAT: 'heartbeat',
  ERROR: 'error',
  HISTORY_SYNC: 'history_sync',
  RECORDER_STATE: 'recorder_state',
  CONTROL_ACK: 'control_ack',
  CONTROL: 'control',
  ACK: 'ack',
};

/** 客户端 -> 服务端 消息类型 */
export const CLIENT_MSG = {
  HELLO: 'hello',
  TEXT_PARTIAL: 'text_partial',
  TEXT_FINAL: 'text_final',
  STATUS: 'status',
  HEARTBEAT: 'heartbeat',
  RECORDER_STATE: 'recorder_state',
  CONTROL_ACK: 'control_ack',
  CONTROL_START: 'control_start',
  CONTROL_STOP: 'control_stop',
  HISTORY_REQUEST: 'history_request',
};

// 控制消息类型集合 = CONTROL_ACTIONS 的键（control_start 等），不是它的值（start 等）
const CONTROL_TYPE_SET = new Set(Object.keys(CONTROL_ACTIONS));

/** 是否控制类消息 */
export function isControlMessage(type) {
  return CONTROL_TYPE_SET.has(type);
}

/** 是否文本类消息 */
export function isTextMessage(type) {
  return type === CLIENT_MSG.TEXT_PARTIAL || type === CLIENT_MSG.TEXT_FINAL;
}

/** 安全的 JSON 解析 */
export function parseMessage(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length > 512 * 1024) return null;
  try {
    const msg = JSON.parse(raw);
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return null;
    if (typeof msg.type !== 'string') return null;
    return msg;
  } catch {
    return null;
  }
}

export function isValidState(s) {
  return typeof s === 'string' && RECORDER_STATES.includes(s);
}

export function isValidRole(r) {
  return typeof r === 'string' && Object.values(ROLE).includes(r);
}

/**
 * 校验文本片段：必须带 sessionId / segmentId / seq / timestamp / isFinal
 * 返回 null 表示合法，否则返回错误原因。
 */
export function validateTextFragment(msg) {
  if (!isTextMessage(msg.type)) return 'not_a_text_message';
  if (typeof msg.sessionId !== 'string' || !msg.sessionId) return 'missing_sessionId';
  if (typeof msg.segmentId !== 'string' || !msg.segmentId) return 'missing_segmentId';
  if (!Number.isInteger(msg.seq) || msg.seq < 1) return 'invalid_seq';
  if (typeof msg.text !== 'string') return 'invalid_text';
  if (typeof msg.timestamp !== 'number' || !Number.isFinite(msg.timestamp)) {
    return 'invalid_timestamp';
  }
  if (typeof msg.isFinal !== 'boolean') return 'invalid_isFinal';
  if (msg.text.length > 65536) return 'text_too_long';
  return null;
}

/**
 * 校验控制指令：必须带 controlId / roomId / sessionId(除 start) / role / token / timestamp
 */
export function validateControlMessage(msg) {
  if (!msg || typeof msg !== 'object') return 'empty_message';
  if (!isControlMessage(msg.type)) return 'not_a_control_message';
  if (typeof msg.controlId !== 'string' || !msg.controlId) return 'missing_controlId';
  if (typeof msg.roomId !== 'string' || !msg.roomId) return 'missing_roomId';
  if (!isValidRole(msg.role)) return 'invalid_role';
  if (typeof msg.token !== 'string' || !msg.token) return 'missing_token';
  if (typeof msg.timestamp !== 'number' || !Number.isFinite(msg.timestamp)) {
    return 'invalid_timestamp';
  }
  if (CONTROL_ACTIONS[msg.type] !== 'start') {
    if (typeof msg.sessionId !== 'string' || !msg.sessionId) return 'missing_sessionId';
  } else if (msg.sessionId !== undefined && msg.sessionId !== null && typeof msg.sessionId !== 'string') {
    return 'invalid_sessionId';
  }
  if (msg.requestedBy !== undefined && typeof msg.requestedBy !== 'string') {
    return 'invalid_requestedBy';
  }
  return null;
}

export function sortBySeq(a, b) {
  return a.seq - b.seq;
}

export function shortId(prefix = 'id') {
  const t = Date.now().toString(36);
  const r = Math.floor(Math.random() * 0xffffff).toString(36).padStart(4, '0');
  return `${prefix}_${t}${r}`;
}
