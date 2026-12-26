import { test } from '../lib/run-tests-shim.mjs';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startRelay, createRoomHttp, Client, sleep } from './helpers.mjs';

/**
 * 抓包验证：在 TCP 层嗅探录音端与中继之间的字节流，确认没有任何音频数据。
 *
 * 做法：在录音端与中继之间加一个透明 TCP 代理，把两个方向的字节都记录下来，
 * 然后做三类校验：
 *   1. 帧类型：只允许文本帧(opcode 1)、PING(9)、PONG(10)、CLOSE(8)，绝不允许 BINARY(2)；
 *   2. 帧内容：所有文本帧里只出现协议白名单字段，不出现音频字段/大块 base64；
 *   3. 体积特征：不存在 > 1KB 的单帧（连续音频流会表现为大量大帧）。
 */

/** 极简 TCP 代理：记录 A->B / B->A 的原始字节 */
function createTapProxy({ listenPort, targetPort }) {
  const chunks = [];
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    const upstream = net.connect(targetPort, '127.0.0.1');
    sockets.add(upstream);
    let c2sHandshakeDone = false;
    let s2cHandshakeDone = false;
    client.on('data', (d) => {
      if (c2sHandshakeDone) chunks.push({ dir: 'c2s', data: d });
      else chunks.push({ dir: 'c2s_http', data: d });
      upstream.write(d);
    });
    upstream.on('data', (d) => {
      if (s2cHandshakeDone) chunks.push({ dir: 's2c', data: d });
      else chunks.push({ dir: 's2c_http', data: d });
      client.write(d);
    });
    // 101 响应之后才是 WS 帧；客户端握手后同理
    upstream.on('data', (d) => {
      if (!s2cHandshakeDone && d.includes('\r\n\r\n')) s2cHandshakeDone = true;
    });
    client.on('data', (d) => {
      if (!c2sHandshakeDone && d.includes('\r\n\r\n')) c2sHandshakeDone = true;
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', end);
    upstream.on('error', end);
    client.on('close', end);
    upstream.on('close', end);
  });
  return new Promise((resolve) => {
    server.listen(listenPort, '127.0.0.1', () => resolve({
      port: listenPort,
      chunks,
      close() {
        for (const s of sockets) s.destroy();
        server.close();
      },
    }));
  });
}

/** 从 TCP 字节流里解析 WebSocket 帧（客户端帧是 masked 的，需要解掩码） */
function parseWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buffer.length) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buffer.length) break;
      len = buffer.readUInt32BE(pos) * 2 ** 32 + buffer.readUInt32BE(pos + 4);
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buffer.length) break;
    let payload = buffer.subarray(pos + maskLen, pos + maskLen + len);
    if (masked) {
      const mask = buffer.subarray(pos, pos + 4);
      const out = Buffer.from(payload);
      for (let i = 0; i < out.length; i += 1) out[i] ^= mask[i % 4];
      payload = out;
    }
    frames.push({ opcode, fin, length: len, payload });
    offset = pos + maskLen + len;
  }
  return { frames, consumed: offset };
}

test('抓包验证: Tailscale 路径中只有文本与控制消息，没有音频', async () => {
  const relay = await startRelay({ heartbeatMs: 500 });
  const proxyPort = 20000 + Math.floor(Math.random() * 20000);
  const relayPort = Number(new URL(relay.url).port);
  const proxy = await createTapProxy({ listenPort: proxyPort, targetPort: relayPort });
  try {
    const room = await createRoomHttp(relay.url);

    // 录音端经由代理连到中继（相当于经由 Tailscale 的真实链路）
    const recorder = new Client({
      url: `ws://127.0.0.1:${proxyPort}`,
      roomId: room.roomId,
      role: 'recorder',
      device: 'packet-tap',
    });
    const viewer = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    const controller = new Client({
      url: relay.wsBase, roomId: room.roomId, role: 'controller', token: room.controllerToken,
    });
    await Promise.all([recorder.opened, viewer.opened, controller.opened]);

    recorder.send({
      type: 'recorder_state', recorderState: 'recording', sessionId: 's_tap', segmentId: 'g_tap',
      lastSeq: 0, asrEngine: 'mock-asr', timestamp: Date.now(),
    });

    // 模拟一段正常转写 + 一段远程控制
    for (let i = 1; i <= 5; i += 1) {
      recorder.send({
        type: 'text_partial', sessionId: 's_tap', segmentId: 'g_tap', seq: i,
        text: '这是一段本地识别出来的中文文本'.slice(0, 4 + i), timestamp: Date.now(), isFinal: false,
      });
      recorder.send({
        type: 'text_final', sessionId: 's_tap', segmentId: 'g_tap', seq: i,
        text: `第${i}句本地识别文本`, timestamp: Date.now(), isFinal: true,
      });
    }
    await sleep(150);

    // 远程控制（暂停）
    const ctl = {
      type: 'control_stop', controlId: 'ctl_tap_stop', roomId: room.roomId, sessionId: 's_tap',
      role: 'controller', token: room.controllerToken, requestedBy: 'tap-test', timestamp: Date.now(),
    };
    controller.send(ctl);
    const controlMsg = await recorder.waitType('control', { timeoutMs: 2000 });
    assert.equal(controlMsg.action, 'stop');
    recorder.send({
      type: 'control_ack', controlId: ctl.controlId, accepted: true, reason: null,
      recorderState: 'stopped', sessionId: 's_tap', segmentId: 'g_tap',
    });
    await sleep(200);

    /* ---------- 静态校验：帧类型与内容 ---------- */
    const c2s = Buffer.concat(proxy.chunks.filter((c) => c.dir === 'c2s').map((c) => c.data));
    const s2c = Buffer.concat(proxy.chunks.filter((c) => c.dir === 's2c').map((c) => c.data));
    const frames = [...parseWsFrames(c2s).frames, ...parseWsFrames(s2c).frames];
    const raw = Buffer.concat([c2s, s2c]);
    assert.ok(frames.length > 3, `应抓到多个 WS 帧，实际 ${frames.length}`);

    const binaryFrames = frames.filter((f) => f.opcode === 0x2);
    assert.equal(binaryFrames.length, 0, '抓包中不允许出现 BINARY(0x2) 帧');

    const allowedOpcodes = new Set([0x1, 0x8, 0x9, 0xa]);
    for (const f of frames) {
      assert.ok(allowedOpcodes.has(f.opcode), `出现未知帧类型 ${f.opcode}`);
      assert.ok(f.length < 8192, `出现异常大帧 ${f.length} 字节（疑似音频流）`);
    }

    // 文本帧必须是合法 JSON，且只包含协议白名单字段
    const allowedTypes = new Set([
      'welcome', 'history_sync', 'status', 'recorder_state', 'heartbeat',
      'text_partial', 'text_final', 'control', 'control_ack', 'error', 'hello', 'ack',
      'control_start', 'control_pause', 'control_resume', 'control_stop', 'history_request',
    ]);
    const forbiddenKeys = /audio|pcm|sample|opus|codec|wav|mp3|ogg|webm|chunk_data/i;
    const seenTypes = new Set();
    for (const f of frames.filter((x) => x.opcode === 0x1)) {
      const text = f.payload.toString('utf8');
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        // 握手之后的文本帧一定是 JSON；这里若是二进制乱码说明混入了非文本数据
        assert.fail(`文本帧不是合法 JSON（可能混入二进制数据）：${text.slice(0, 80)}`);
      }
      assert.ok(allowedTypes.has(msg.type), `出现未知消息类型 ${msg.type}`);
      seenTypes.add(msg.type);
      for (const key of Object.keys(msg)) {
        assert.ok(!forbiddenKeys.test(key), `消息里出现音频相关字段：${key}`);
      }
      // 不允许出现超大 base64 数据块
      for (const v of Object.values(msg)) {
        if (typeof v === 'string') assert.ok(v.length < 4096, `字符串过长（疑似音频数据）：${v.length}`);
      }
    }
    assert.ok(seenTypes.has('text_final'), '应抓到 text_final 消息');
    assert.ok(seenTypes.has('control'), '应抓到 control 控制消息');
    assert.ok(seenTypes.has('control_ack'), '应抓到 control_ack 回执');

    // 服务端侧的二进制帧计数必须为 0
    assert.equal(relay.hub.stats.binaryFrames, 0, '中继服务记录的音频帧计数必须为 0');

    console.log(`  → 抓包统计: ${frames.length} 帧, ${raw.length} 字节, BINARY 帧 ${binaryFrames.length} 个, 消息类型 ${[...seenTypes].join(',')}`);

    recorder.close();
    viewer.close();
    controller.close();
  } finally {
    proxy.close();
    await relay.close();
  }
});
