/**
 * LocalScribe 中继服务入口（零依赖 Node >= 22）
 *
 * 职责：只转发「文本片段 / 控制消息 / 会话状态 / 心跳」。
 * 明确不存在：音频上传接口、音频存储、音频转发、音频文件落盘。
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Hub } from './lib/hub.mjs';
import { createStore } from './lib/store.mjs';
import {
  sendJson,
  sendText,
  readJsonBody,
  serveStatic,
  queryParams,
  matchPath,
} from './lib/http.mjs';
import { createWsConnection, isUpgradeRequest, handshakeAccept } from './lib/ws.mjs';
import { ROLE, isValidRole, SERVER_MSG, parseMessage } from '../shared/protocol.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(__dirname);
const PUBLIC_DIR = join(__dirname, 'public');

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '0.0.0.0';
const DB_FILE = process.env.LOCALSCRIBE_DB ?? join(ROOT, 'data', 'localscribe.db');
const FORCE_MEMORY = process.env.LOCALSCRIBE_MEMORY === '1';
const ACK_TIMEOUT_MS = Number(process.env.CONTROL_ACK_TIMEOUT_MS ?? 5000);
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS ?? 15000);
const RETENTION_MS = Number(process.env.ROOM_RETENTION_MS ?? 20 * 60 * 1000);
const HISTORY_LIMIT = Number(process.env.HISTORY_LIMIT ?? 500);
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS ?? 24 * 3600 * 1000);

export function createApp({ store, hub } = {}) {
  const theStore = store ?? createStore({ file: DB_FILE, forceMemory: FORCE_MEMORY });
  const theHub =
    hub ??
    new Hub({
      store: theStore,
      ackTimeoutMs: ACK_TIMEOUT_MS,
      heartbeatMs: HEARTBEAT_MS,
      retentionMs: RETENTION_MS,
      historyLimit: HISTORY_LIMIT,
    });

  /** @type {Set<{conn:any, hubConn:any}>} */
  const connections = new Set();

  const server = createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error', message: String(err?.message ?? err) });
      } else {
        res.end();
      }
    }
  });

  async function route(req, res) {
    const url = req.url ?? '/';
    const pathname = url.split('?')[0];
    const method = (req.method ?? 'GET').toUpperCase();

    /* ---------- 静态资源（仅 GET/HEAD） ---------- */
    if ((method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/') && pathname !== '/ws') {
      const mapping = [
        ['/', 'index.html'],
        ['/viewer', 'index.html'],
        ['/controller', 'controller.html'],
        ['/recorder', 'recorder.html'],
      ];
      for (const [prefix, file] of mapping) {
        if (pathname === prefix) {
          if (serveStatic(res, PUBLIC_DIR, file)) return;
        }
      }
      if (serveStatic(res, PUBLIC_DIR, pathname.slice(1))) return;
    }

    /* ---------- 健康检查 ---------- */
    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        service: 'local-scribe-relay',
        uptimeSec: Math.round(process.uptime()),
        audio: 'not-accepted-by-design',
        stats: theHub.stats,
        rooms: theHub.rooms.size,
        storage: theStore.constructor.name,
      });
    }

    /* ---------- 创建房间 ---------- */
    if (pathname === '/api/rooms' && method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      const ttlMs = Number(body?.ttlMs ?? ROOM_TTL_MS);
      const room = theHub.createRoom({ ttlMs: Number.isFinite(ttlMs) ? ttlMs : ROOM_TTL_MS });
      return sendJson(res, 201, {
        roomId: room.roomId,
        roomCode: room.roomCode,
        controllerToken: room.controllerToken,
        expiresAt: room.expiresAt,
        ws: '/ws?room=<roomId>&role=viewer|controller|recorder',
        viewerUrl: `/?room=${room.roomCode}&role=viewer`,
        controllerUrl: `/?room=${room.roomCode}&role=controller`,
        recorderUrl: `/?room=${room.roomCode}&role=recorder`,
        note: '音频不经过本服务；令牌请自行保管，仅控制端需要。',
      });
    }

    /* ---------- 房间连接二维码 ---------- */
    const qrMatch = matchPath('/api/rooms/:id/qrcode', pathname);
    if (qrMatch && method === 'GET') {
      const room = theHub.findRoomById(qrMatch.id);
      if (!room) return sendJson(res, 404, { error: 'room_not_found' });
      const params = queryParams(url);
      const role = params.get('role') ?? ROLE.VIEWER;
      const withToken = params.get('token') === '1';
      const proto = (req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted) ? 'wss' : 'ws';
      const host = req.headers['x-forwarded-host'] ?? req.headers.host ?? `127.0.0.1:${PORT}`;
      const relayUrl = `${proto}://${host}`;
      const info = { v: 1, relay: relayUrl, room: room.code, role, roomId: room.id };
      if (withToken && role === ROLE.CONTROLLER) info.token = room.controller_token;
      const deepLink = buildDeepLink(info);
      return sendJson(res, 200, {
        roomId: room.id,
        roomCode: room.code,
        role,
        relay: relayUrl,
        // 二维码文本（tsync:// 深链，App 与浏览器都能解析）
        text: deepLink,
        // 同时给出 JSON 形式，方便别的客户端直接消费
        json: JSON.stringify(info),
        note: 'audio is not part of this link; it only carries relay/room/role/token',
      });
    }

    /* ---------- 用房间码换 roomId（App 扫码后解析用） ---------- */
    const byCodeMatch = matchPath('/api/rooms/by-code/:code', pathname);
    if (byCodeMatch && method === 'GET') {
      const room = theHub.findRoomByCode(byCodeMatch.code.toUpperCase());
      if (!room) return sendJson(res, 404, { error: 'room_not_found' });
      const rs = theHub.rooms.get(room.id);
      return sendJson(res, 200, {
        roomId: room.id,
        roomCode: room.code,
        recorderOnline: Boolean(rs?.recorder) && !rs.recorder.closed,
        recorderState: rs?.state ?? 'idle',
        sessionId: rs?.sessionId ?? null,
        segmentId: rs?.segmentId ?? null,
        textFragments: theStore.countFragments(room.id),
      });
    }

    /* ---------- 房间信息 ---------- */
    const infoMatch = matchPath('/api/rooms/:id', pathname);
    if (infoMatch && method === 'GET') {
      const room = theHub.findRoomById(infoMatch.id);
      if (!room) return sendJson(res, 404, { error: 'room_not_found' });
      const rs = theHub.rooms.get(infoMatch.id);
      return sendJson(res, 200, {
        roomId: room.id,
        roomCode: room.code,
        expiresAt: room.expires_at,
        recorderOnline: Boolean(rs?.recorder),
        recorderState: rs?.state ?? 'idle',
        sessionId: rs?.sessionId ?? null,
        segmentId: rs?.segmentId ?? null,
        textFragments: theStore.countFragments(room.id),
      });
    }

    /* ---------- 历史文本 ---------- */
    const histMatch = matchPath('/api/rooms/:id/history', pathname);
    if (histMatch && method === 'GET') {
      const room = theHub.findRoomById(histMatch.id);
      if (!room) return sendJson(res, 404, { error: 'room_not_found' });
      const params = queryParams(url);
      const sessionId = params.get('sessionId') ?? undefined;
      const limit = Math.min(Number(params.get('limit') ?? HISTORY_LIMIT), 5000);
      const rows = theStore.listFragments(room.id, { sessionId });
      const fragments = rows.slice(-limit).map((r) => ({
        sessionId: r.session_id,
        segmentId: r.segment_id,
        seq: r.seq,
        text: r.text,
        timestamp: r.ts,
        isFinal: Boolean(r.is_final),
        speaker: r.speaker ?? null,
      }));
      return sendJson(res, 200, {
        roomId: room.id,
        sessionId: sessionId ?? null,
        total: rows.length,
        fragments,
      });
    }

    /* ---------- 历史导出（Markdown / TXT） ---------- */
    const exportMatch = matchPath('/api/rooms/:id/export', pathname);
    if (exportMatch && method === 'GET') {
      const room = theHub.findRoomById(exportMatch.id);
      if (!room) return sendJson(res, 404, { error: 'room_not_found' });
      const params = queryParams(url);
      const format = (params.get('format') ?? 'md').toLowerCase();
      const rows = theStore.listFragments(room.id, {});
      const body = format === 'txt' ? renderTxt(rows, room) : renderMarkdown(rows, room);
      const ext = format === 'txt' ? 'txt' : 'md';
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="localscribe-${room.code}.${ext}"`,
        'cache-control': 'no-store',
      });
      return res.end(body);
    }

    /* ---------- 轮换房间码 ---------- */
    const rotateMatch = matchPath('/api/rooms/:id/rotate-code', pathname);
    if (rotateMatch && method === 'POST') {
      const room = theHub.findRoomById(rotateMatch.id);
      if (!room) return sendJson(res, 404, { error: 'room_not_found' });
      const body = await readJsonBody(req).catch(() => ({}));
      if (!timingSafe(body?.controllerToken, room.controller_token)) {
        return sendJson(res, 403, { error: 'controller_unauthorized' });
      }
      const out = theHub.rotateRoomCode(room.id);
      return sendJson(res, 200, {
        roomId: out.roomId,
        roomCode: out.roomCode,
        note: '旧房间码立即失效，请重新分发查看链接。',
      });
    }

    /* ---------- 连接诊断（不依赖 WS 客户端，便于抓包 / 自检） ---------- */
    if (pathname === '/api/connections' && method === 'GET') {
      const rooms = [];
      for (const [roomId, rs] of theHub.rooms) {
        rooms.push({
          roomId,
          recorderOnline: Boolean(rs.recorder) && !rs.recorder.closed,
          recorderState: rs.state,
          sessionId: rs.sessionId,
          segmentId: rs.segmentId,
          lastSeq: rs.lastSeq,
          viewers: [...rs.conns].filter((c) => c.role === ROLE.VIEWER).length,
          controllers: [...rs.conns].filter((c) => c.role === ROLE.CONTROLLER).length,
          pendingControls: rs.pending.size,
        });
      }
      return sendJson(res, 200, { rooms, stats: theHub.stats });
    }

    /* ---------- 兜底 ---------- */
    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not_found' });
    return sendText(res, 404, 'not found');
  }

  /* ---------- WebSocket 升级 ---------- */
  server.on('upgrade', (req, socket) => {
    const url = req.url ?? '/';
    const pathname = url.split('?')[0];
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isUpgradeRequest(req)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${handshakeAccept(key)}\r\n\r\n`,
    );

    const params = queryParams(url);
    const roomId = params.get('room');
    const role = params.get('role');
    const device = params.get('device') ?? undefined;

    if (!roomId || !isValidRole(role ?? '')) {
      const bad = createWsConnection(socket);
      bad.sendJson({
        type: SERVER_MSG.ERROR,
        code: 'bad_request',
        message: '需要 ?room=<roomId>&role=recorder|controller|viewer',
      });
      bad.close(1008, 'bad request');
      return;
    }

    const ws = createWsConnection(socket, {
      onBinary: (len) => theHub.noteBinaryFrame(roomId, len),
      onClose: () => {
        if (entry) {
          connections.delete(entry);
          theHub.detach(entry.hubConn);
        }
      },
    });

    const hubConn = {
      roomId,
      role,
      device,
      /** 角色声明（仅用于日志与状态展示；真正鉴权在控制指令令牌上） */
      send: (obj) => ws.sendJson(obj),
      close: (code = 1000, reason = '') => ws.close(code, reason),
      get closed() {
        return ws.closed;
      },
    };

    const entry = { conn: ws, hubConn };
    const attached = theHub.attach(hubConn);
    if (!attached) {
      hubConn.send({ type: SERVER_MSG.ERROR, code: 'room_not_found', message: 'room_not_found' });
      ws.close(4404, 'room_not_found');
      return;
    }
    connections.add(entry);

    ws.on('text', (raw) => {
      theHub.handleRawText(hubConn, raw);
    });
    ws.on('binary', (len) => {
      // 双层保险：createWsConnection 已丢弃，这里只可能收到通知
      void len;
    });
  });

  return { server, hub: theHub, store: theStore, connections };
}

/** 生成 tsync:// 深链（与 App 的 ConnectQr.encodeDeepLink 保持一致） */
function buildDeepLink(info) {
  const enc = (v) => encodeURIComponent(v);
  const parts = [`relay=${enc(info.relay)}`, `room=${enc(info.room)}`, `role=${enc(info.role)}`];
  if (info.token) parts.push(`token=${enc(info.token)}`);
  if (info.roomId) parts.push(`roomId=${enc(info.roomId)}`);
  return `tsync://connect?${parts.join('&')}`;
}

function renderMarkdown(rows, room) {
  const lines = [
    `# LocalScribe 转写文本`,
    '',
    `- 房间码：\`${room.code}\``,
    `- 导出时间：${new Date().toISOString()}`,
    '- 说明：音频仅存在于录音设备本地，本文件只包含识别后的文本。',
    '',
  ];
  let lastSession = null;
  let lastSegment = null;
  for (const r of rows) {
    if (r.session_id !== lastSession) {
      lines.push(`## 会话 \`${r.session_id}\``, '');
      lastSession = r.session_id;
      lastSegment = null;
    }
    if (r.segment_id !== lastSegment) {
      lines.push(`### 片段 \`${r.segment_id}\``, '');
      lastSegment = r.segment_id;
    }
    const time = new Date(r.ts).toISOString().slice(11, 19);
    lines.push(`- \`#${r.seq}\` [${time}]${r.is_final ? '' : ' (临时)'} ${r.text}`);
  }
  lines.push('');
  return lines.join('\n');
}

function renderTxt(rows, room) {
  const lines = [`LocalScribe 转写文本  room=${room.code}  exported=${new Date().toISOString()}`];
  let lastSegment = null;
  for (const r of rows) {
    if (r.segment_id !== lastSegment) {
      lines.push(`\n--- segment ${r.segment_id} (session ${r.session_id}) ---`);
      lastSegment = r.segment_id;
    }
    const time = new Date(r.ts).toISOString().slice(11, 19);
    lines.push(`[${time}] #${r.seq}${r.is_final ? '' : ' ~'} ${r.text}`);
  }
  return `${lines.join('\n')}\n`;
}

function timingSafe(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------- 直接运行 ---------- */
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const app = createApp();
  app.server.listen(PORT, HOST, () => {
    console.log(`[local-scribe] relay listening on http://${HOST}:${PORT}`);
    console.log(`[local-scribe] viewer:     http://<host>:${PORT}/?room=<roomCode>&role=viewer`);
    console.log(`[local-scribe] controller: http://<host>:${PORT}/?room=<roomCode>&role=controller`);
    console.log('[local-scribe] 仅转发文本、控制消息与状态；音频不会经过本服务。');
  });
  const shutdown = () => {
    console.log('\n[local-scribe] shutting down...');
    app.hub.close();
    app.server.close(() => {
      app.store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export { randomBytes };
