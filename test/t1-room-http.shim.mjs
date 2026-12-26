import { test } from '../lib/run-tests-shim.mjs';
import assert from 'node:assert/strict';
import { startRelay, createRoomHttp } from './helpers.mjs';

test('HTTP: 健康检查与房间接口', async () => {
  const relay = await startRelay();
  try {
    const health = await (await fetch(`${relay.url}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.audio, 'not-accepted-by-design');
    assert.equal(health.stats.binaryFrames, 0);

    const room = await createRoomHttp(relay.url);
    assert.match(room.roomId, /^rm_/);
    assert.match(room.roomCode, /^[A-Z0-9]{6}$/);
    assert.ok(room.controllerToken.length >= 32);

    const info = await (await fetch(`${relay.url}/api/rooms/${room.roomId}`)).json();
    assert.equal(info.roomCode, room.roomCode);
    assert.equal(info.recorderState, 'idle');

    const hist = await (await fetch(`${relay.url}/api/rooms/${room.roomId}/history`)).json();
    assert.deepEqual(hist.fragments, []);
  } finally {
    await relay.close();
  }
});

test('HTTP: 轮换房间码需要正确令牌', async () => {
  const relay = await startRelay();
  try {
    const room = await createRoomHttp(relay.url);
    const bad = await fetch(`${relay.url}/api/rooms/${room.roomId}/rotate-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ controllerToken: 'wrong' }),
    });
    assert.equal(bad.status, 403);

    const ok = await fetch(`${relay.url}/api/rooms/${room.roomId}/rotate-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ controllerToken: room.controllerToken }),
    });
    assert.equal(ok.status, 200);
    const out = await ok.json();
    assert.notEqual(out.roomCode, room.roomCode);
    assert.match(out.roomCode, /^[A-Z0-9]{6}$/);
  } finally {
    await relay.close();
  }
});

test('HTTP: 不存在的房间返回 404，不存在音频上传接口', async () => {
  const relay = await startRelay();
  try {
    assert.equal((await fetch(`${relay.url}/api/rooms/rm_nope`)).status, 404);
    assert.equal((await fetch(`${relay.url}/api/rooms/rm_nope/history`)).status, 404);

    // 任何「音频上传」路径都不应该存在
    const uploadRes = await fetch(`${relay.url}/api/upload`, { method: 'POST', body: 'x' });
    assert.equal(uploadRes.status, 404);
    const audioRes = await fetch(`${relay.url}/api/audio`, { method: 'POST', body: 'x' });
    assert.equal(audioRes.status, 404);
  } finally {
    await relay.close();
  }
});
