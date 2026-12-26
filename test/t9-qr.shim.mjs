import { test } from '../lib/run-tests-shim.mjs';
import assert from 'node:assert/strict';
import { startRelay, createRoomHttp } from './helpers.mjs';

test('二维码接口: 返回 tsync 深链 + JSON，含 relay/room/role', async () => {
  const relay = await startRelay();
  try {
    const room = await createRoomHttp(relay.url);
    const res = await fetch(`${relay.url}/api/rooms/${room.roomId}/qrcode?role=viewer`);
    assert.equal(res.status, 200);
    const qr = await res.json();
    assert.equal(qr.roomId, room.roomId);
    assert.equal(qr.roomCode, room.roomCode);
    assert.equal(qr.role, 'viewer');
    assert.match(qr.text, /^tsync:\/\/connect\?/);
    assert.match(qr.text, /relay=/);
    assert.match(qr.text, /room=/);
    assert.match(qr.text, /role=viewer/);
    // viewer 的二维码不带 token
    assert.ok(!qr.text.includes('token='), 'viewer 二维码不应包含控制令牌');

    const json = JSON.parse(qr.json);
    assert.equal(json.room, room.roomCode);
    assert.equal(json.role, 'viewer');
    assert.equal(json.v, 1);
  } finally {
    await relay.close();
  }
});

test('二维码接口: controller 角色带 token 时包含控制令牌', async () => {
  const relay = await startRelay();
  try {
    const room = await createRoomHttp(relay.url);
    const res = await fetch(`${relay.url}/api/rooms/${room.roomId}/qrcode?role=controller&token=1`);
    const qr = await res.json();
    assert.equal(qr.role, 'controller');
    assert.ok(qr.text.includes('token='), 'controller 二维码应包含控制令牌');
    assert.ok(qr.text.includes(room.controllerToken));
    assert.ok(qr.json.includes(room.controllerToken));
  } finally {
    await relay.close();
  }
});

test('房间码解析接口: by-code 返回 roomId 与状态', async () => {
  const relay = await startRelay();
  try {
    const room = await createRoomHttp(relay.url);
    const res = await fetch(`${relay.url}/api/rooms/by-code/${room.roomCode}`);
    assert.equal(res.status, 200);
    const info = await res.json();
    assert.equal(info.roomId, room.roomId);
    assert.equal(info.roomCode, room.roomCode);
    assert.equal(info.recorderState, 'idle');

    // 不存在的码
    const bad = await fetch(`${relay.url}/api/rooms/by-code/ZZZZZZ`);
    assert.equal(bad.status, 404);
  } finally {
    await relay.close();
  }
});

test('控制动作: 只有开始与结束，pause/resume 已不存在', async () => {
  const relay = await startRelay();
  try {
    const room = await createRoomHttp(relay.url);
    // 协议层已不含 pause/resume
    const proto = await import('../shared/protocol.mjs');
    assert.equal(proto.CONTROL_ACTIONS.control_pause, undefined);
    assert.equal(proto.CONTROL_ACTIONS.control_resume, undefined);
    assert.equal(proto.CONTROL_ACTIONS.control_start, 'start');
    assert.equal(proto.CONTROL_ACTIONS.control_stop, 'stop');
    // RECORDER_STATE 里没有 paused
    assert.ok(!proto.RECORDER_STATES.includes('paused'));
    void room;
  } finally {
    await relay.close();
  }
});
