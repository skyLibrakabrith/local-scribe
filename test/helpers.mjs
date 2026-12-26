/**
 * 测试辅助：内存版中继 + 会用原生 WebSocket(全局) 的极简客户端。
 */
import { createApp } from '../relay/server.mjs';
import { createStore } from '../relay/lib/store.mjs';
import { Hub } from '../relay/lib/hub.mjs';

/** 启动一个内存版中继服务，返回 { url, wsBase, close, hub, store } */
export async function startRelay(env = {}) {
  const store = createStore({ forceMemory: true });
  const hub = new Hub({
    store,
    ackTimeoutMs: env.ackTimeoutMs ?? 300,
    heartbeatMs: env.heartbeatMs ?? 200,
    historyLimit: env.historyLimit ?? 500,
    retentionMs: env.retentionMs ?? 60_000,
  });
  process.env.LOCALSCRIBE_MEMORY = '1';
  const app = createApp({ store, hub });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    hub,
    store,
    async close() {
      hub.close();
      // 主动断开所有 WS 连接，否则 server.close() 会一直等这些 keep-alive 连接
      for (const entry of [...app.connections]) {
        try { entry.conn.close(1001, 'server closing'); } catch { /* ignore */ }
      }
      await new Promise((resolve) => {
        app.server.close(resolve);
        app.server.closeAllConnections?.();
      });
      store.close();
    },
  };
}

/** 简易 WS 客户端封装，收集所有消息并可按类型等待 */
export class Client {
  constructor({ url, roomId, role, device, token }) {
    const params = new URLSearchParams({ room: roomId, role });
    if (device) params.set('device', device);
    if (token) params.set('token', token);
    this.ws = new WebSocket(`${url}/ws?${params.toString()}`);
    this.messages = [];
    this._waiters = [];
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.messages.push(msg);
      this._flush();
    });
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
  }

  _flush() {
    for (const w of [...this._waiters]) {
      const hit = this.messages.slice(w.from).find(w.pred);
      if (hit) {
        w.resolve(hit);
        this._waiters = this._waiters.filter((x) => x !== w);
      }
    }
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  /** 等待满足条件的一条消息（从 from 索引开始查） */
  waitFor(pred, { timeoutMs = 2000, from = 0 } = {}) {
    const existing = this.messages.slice(from).find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve, from };
      this._waiters.push(w);
      setTimeout(() => {
        this._waiters = this._waiters.filter((x) => x !== w);
        reject(new Error(`timeout waiting for message; got: ${this.messages.map((m) => m.type).join(',')}`));
      }, timeoutMs).unref?.();
    });
  }

  waitType(type, opts) {
    return this.waitFor((m) => m.type === type, opts);
  }

  mark() {
    return this.messages.length;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 直接调用服务端 HTTP 接口创建房间 */
export async function createRoomHttp(base) {
  const res = await fetch(`${base}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  return res.json();
}
