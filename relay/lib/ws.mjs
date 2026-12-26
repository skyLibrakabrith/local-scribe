/**
 * RFC 6455 WebSocket 的最小服务端实现（零依赖，全局无第三方包）。
 * 只做项目需要的事：握手、文本帧、ping/pong、close。
 * 明确**不实现也不解析**二进制音频帧：收到 BINARY 帧直接计数并丢弃。
 */
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = {
  CONT: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

export const MAX_FRAME = 512 * 1024; // 单帧上限，防止内存被撑爆

export function isUpgradeRequest(req) {
  const u = req.headers.upgrade;
  return typeof u === 'string' && u.toLowerCase() === 'websocket';
}

/** 提取握手响应 key */
export function handshakeAccept(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/**
 * 创建 WebSocket 连接对象。
 * @param {import('node:net').Socket} socket
 * @param {{maxFrame?: number, onBinary?: (len:number)=>void, onClose?: ()=>void}} opts
 */
export function createWsConnection(socket, opts = {}) {
  const state = { closed: false, buffer: Buffer.alloc(0) };
  const maxFrame = opts.maxFrame ?? MAX_FRAME;
  const listeners = {
    open: () => {},
    text: () => {},
    binary: () => {},
    close: () => {},
  };

  function sendFrame(opcode, payload) {
    if (state.closed || socket.destroyed) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(len, 6);
    }
    try {
      socket.write(Buffer.concat([header, payload]));
      return true;
    } catch {
      return false;
    }
  }

  function sendText(text) {
    return sendFrame(OPCODE.TEXT, Buffer.from(String(text), 'utf8'));
  }

  function sendJson(obj) {
    return sendText(JSON.stringify(obj));
  }

  function close(code = 1000, reason = '') {
    if (state.closed) return;
    state.closed = true;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    sendFrame(OPCODE.CLOSE, payload);
    try {
      socket.end();
    } catch {
      /* ignore */
    }
    listeners.close();
    opts.onClose?.();
  }

  let fragBuffers = null;
  let fragOpcode = null;

  function handleFrame(opcode, payload) {
    switch (opcode) {
      case OPCODE.TEXT:
        if (fragBuffers === null) {
          listeners.text(payload.toString('utf8'));
        } else {
          fragBuffers.push(payload);
          fragOpcode = opcode;
        }
        break;
      case OPCODE.CONT:
        if (fragBuffers !== null) {
          fragBuffers.push(payload);
        }
        break;
      case OPCODE.BINARY:
        // 铁律：音频不进、不出。计数后丢弃，不做任何转发。
        opts.onBinary?.(payload.length);
        listeners.binary(payload.length);
        break;
      case OPCODE.CLOSE:
        close(1000, 'peer');
        break;
      case OPCODE.PING:
        sendFrame(OPCODE.PONG, payload);
        break;
      case OPCODE.PONG:
        break;
      default:
        break;
    }
    void fragOpcode;
  }

  socket.on('data', (chunk) => {
    if (state.closed) return;
    state.buffer = Buffer.concat([state.buffer, chunk]);
    while (state.buffer.length >= 2) {
      const b0 = state.buffer[0];
      const b1 = state.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (state.buffer.length < 4) return;
        payloadLen = state.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (state.buffer.length < 10) return;
        const hi = state.buffer.readUInt32BE(2);
        const lo = state.buffer.readUInt32BE(6);
        payloadLen = hi * 2 ** 32 + lo;
        offset = 10;
      }
      if (payloadLen > maxFrame) {
        close(1009, 'frame too large');
        return;
      }
      const maskLen = masked ? 4 : 0;
      const total = offset + maskLen + payloadLen;
      if (state.buffer.length < total) return;

      let payload = state.buffer.subarray(offset + maskLen, total);
      if (masked) {
        const mask = state.buffer.subarray(offset, offset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= mask[i % 4];
        }
      }
      state.buffer = state.buffer.subarray(total);

      if (!fin) {
        if (fragBuffers === null) {
          fragBuffers = [];
          fragOpcode = opcode;
        }
        fragBuffers.push(payload);
        continue;
      }
      if (fragBuffers !== null) {
        fragBuffers.push(payload);
        const merged = Buffer.concat(fragBuffers);
        const firstOpcode = fragOpcode ?? opcode;
        fragBuffers = null;
        fragOpcode = null;
        handleFrame(firstOpcode, merged);
        continue;
      }
      handleFrame(opcode, payload);
    }
  });

  socket.on('error', () => {
    if (!state.closed) close(1011, 'socket error');
  });
  socket.on('close', () => {
    if (!state.closed) {
      state.closed = true;
      listeners.close();
      opts.onClose?.();
    }
  });

  return {
    socket,
    sendText,
    sendJson,
    close,
    get closed() {
      return state.closed;
    },
    on(event, fn) {
      if (listeners[event]) listeners[event] = fn;
      return this;
    },
  };
}
