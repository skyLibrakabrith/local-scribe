import { test } from '../lib/run-tests-shim.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { startRelay, createRoomHttp, Client, sleep } from './helpers.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === '.run' || name === 'data') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

test('硬约束: 中继服务代码中不存在音频上传/存储/转发逻辑', () => {
  const files = walk(join(ROOT, 'relay')).filter((f) => ['.mjs', '.js'].includes(extname(f)));
  assert.ok(files.length > 0, '应能找到中继服务源码');

  const forbidden = [
    /multipart\/form-data/i,
    /Content-Type.*audio/,
    /audio\/(wav|mp3|mpeg|ogg|webm|pcm|flac)/i,
    /writeFileSync?\([^)]*\.(wav|mp3|pcm|opus|webm)/i,
    /createWriteStream\(/,
    /\.(wav|mp3|pcm|flac|opus)\b/i,
    /uploadAudio|audio_upload|receiveAudio|forwardAudio|relayAudio/i,
  ];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const re of forbidden) {
      assert.ok(!re.test(src), `${file} 命中禁止模式 ${re}`);
    }
  }
});

test('硬约束: WS 二进制帧（音频）被丢弃且不转发给任何客户端', async () => {
  const relay = await startRelay({ heartbeatMs: 500 });
  try {
    const room = await createRoomHttp(relay.url);
    const recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
    const viewer = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    await Promise.all([recorder.opened, viewer.opened]);
    await sleep(100);

    const viewerBefore = viewer.messages.length;
    // 模拟录音端「试图」发送音频二进制帧（正常实现绝不会做，这里验证服务端兜底）
    recorder.ws.send(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    await sleep(200);

    assert.equal(relay.hub.stats.binaryFrames, 1, '服务端应记录到 1 个二进制帧');
    assert.equal(relay.hub.stats.binaryBytes, 10);

    // 查看端不应收到任何二进制之外的新内容
    const after = viewer.messages.slice(viewerBefore).filter((m) => m.type === 'binary');
    assert.equal(after.length, 0);
    for (const m of viewer.messages) {
      assert.equal(typeof m, 'object');
      assert.notEqual(m.type, 'binary');
      assert.notEqual(m.type, 'audio');
    }

    // 审计日志里应有 binary_frame_dropped 记录
    const audits = relay.store.audits.filter((a) => a.action === 'binary_frame_dropped');
    assert.equal(audits.length, 1);

    recorder.close();
    viewer.close();
  } finally {
    await relay.close();
  }
});

test('硬约束: 协议里没有音频字段，只有文本/控制/状态/心跳', async () => {
  const proto = readFileSync(join(ROOT, 'shared', 'protocol.mjs'), 'utf8');
  const types = [...proto.matchAll(/type:\s*'([a-z_]+)'/g)].map((m) => m[1]);
  console.log('  → 协议类型:', types.join(', ') || '(枚举形式)');
  // 无论枚举写法如何，整份协议源码都不应出现音频相关字样
  for (const bad of ['audio_stream', 'audio_frame', 'pcm', 'opus', 'webm', 'wav', 'mp3']) {
    assert.ok(!new RegExp(bad, 'i').test(proto), `协议不应包含音频相关内容：${bad}`);
  }
  // 文本片段/控制消息字段校验必须要求这些字段
  for (const field of ['sessionId', 'segmentId', 'seq', 'timestamp', 'isFinal']) {
    assert.ok(proto.includes(field), `协议应声明字段 ${field}`);
  }
  for (const field of ['controlId', 'roomId', 'role', 'token', 'timestamp']) {
    assert.ok(proto.includes(field), `控制指令应声明字段 ${field}`);
  }
});

test('硬约束: 端侧 ASR 适配器不含任何网络调用', () => {
  const src = readFileSync(join(ROOT, 'recorder', 'engine.sherpa-onnx.mjs'), 'utf8');
  for (const re of [/fetch\(/, /http\.request/, /https\.request/, /new WebSocket/, /net\.connect/, /axios/]) {
    assert.ok(!re.test(src), `端侧适配器不应出现网络调用：${re}`);
  }
});
