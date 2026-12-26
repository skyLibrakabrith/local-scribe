import { test } from '../lib/run-tests-shim.mjs';
import assert from 'node:assert/strict';
import { startRelay, createRoomHttp, Client, sleep } from './helpers.mjs';

/** 创建房间 + recorder + controller，并让 recorder 自动应答 control 指令 */
async function setup(relay, { autoAck = true } = {}) {
  const room = await createRoomHttp(relay.url);
  const recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
  const controller = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'controller', token: room.controllerToken });
  const viewer = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
  await Promise.all([recorder.opened, controller.opened, viewer.opened]);

  let state = 'idle';
  if (autoAck) {
    recorder.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type !== 'control') return;
      const next = { start: 'recording', stop: 'stopped' }[msg.action];
      state = next;
      recorder.send({
        type: 'recorder_state', recorderState: next,
        sessionId: 's_main', segmentId: 'g_1', lastSeq: 0, timestamp: Date.now(),
      });
      recorder.send({
        type: 'control_ack', controlId: msg.controlId, accepted: true, reason: null,
        recorderState: next, sessionId: 's_main', segmentId: 'g_1',
      });
    });
  }
  recorder.send({
    type: 'recorder_state', recorderState: 'idle', sessionId: null, segmentId: null,
    lastSeq: 0, timestamp: Date.now(),
  });
  return { room, recorder, controller, viewer };
}

function controlMsg(room, overrides = {}) {
  return {
    controlId: `ctl_${Math.random().toString(36).slice(2, 10)}`,
    roomId: room.roomId,
    role: 'controller',
    token: room.controllerToken,
    sessionId: 's_main',
    requestedBy: 'test',
    timestamp: Date.now(),
    ...overrides,
  };
}

test('控制: 已授权 controller 可开始/暂停/继续/结束且都有 ack', async () => {
  const relay = await startRelay({ ackTimeoutMs: 800 });
  try {
    const { room, controller, viewer } = await setup(relay);

    const steps = [
      ['control_start', null, 'recording'],
      ['control_stop', 's_main', 'stopped'],
    ];
    for (const [type, sessionId, expectState] of steps) {
      const mark = controller.mark();
      const msg = controlMsg(room, { type, sessionId });
      if (sessionId === null) delete msg.sessionId;
      controller.send(msg);
      const ack = await controller.waitFor((m) => m.type === 'control_ack' && m.controlId === msg.controlId, { from: mark });
      assert.equal(ack.accepted, true, `${type} 应被接受`);
      assert.equal(ack.recorderState, expectState);

      const st = await viewer.waitFor((m) => m.type === 'status' && m.recorderState === expectState, { from: 0, timeoutMs: 2000 });
      assert.equal(st.recorderState, expectState);
    }
  } finally {
    await relay.close();
  }
});

test('控制: viewer 无法发送控制指令', async () => {
  const relay = await startRelay({ ackTimeoutMs: 800 });
  try {
    const { room, viewer } = await setup(relay);
    const mark = viewer.mark();
    const msg = controlMsg(room, { type: 'control_start', role: 'viewer' });
    viewer.send(msg);
    const ack = await viewer.waitFor((m) => m.type === 'control_ack' && m.controlId === msg.controlId, { from: mark });
    assert.equal(ack.accepted, false);
    assert.equal(ack.reason, 'controller_unauthorized');
  } finally {
    await relay.close();
  }
});

test('控制: 错误令牌被拒绝（controller_unauthorized）', async () => {
  const relay = await startRelay({ ackTimeoutMs: 800 });
  try {
    const { room, controller } = await setup(relay);
    const mark = controller.mark();
    const msg = controlMsg(room, { type: 'control_start', token: 'deadbeef' });
    controller.send(msg);
    const ack = await controller.waitFor((m) => m.type === 'control_ack' && m.controlId === msg.controlId, { from: mark });
    assert.equal(ack.accepted, false);
    assert.equal(ack.reason, 'controller_unauthorized');
  } finally {
    await relay.close();
  }
});

test('控制: 状态冲突被拒绝（录音中不能再次开始）', async () => {
  const relay = await startRelay({ ackTimeoutMs: 800 });
  try {
    const { room, controller } = await setup(relay);
    const start = controlMsg(room, { type: 'control_start' });
    delete start.sessionId;
    controller.send(start);
    await controller.waitFor((m) => m.type === 'control_ack' && m.controlId === start.controlId && m.accepted);

    const mark = controller.mark();
    const again = controlMsg(room, { type: 'control_start' });
    delete again.sessionId;
    controller.send(again);
    const ack = await controller.waitFor((m) => m.type === 'control_ack' && m.controlId === again.controlId, { from: mark });
    assert.equal(ack.accepted, false);
    assert.equal(ack.reason, 'recorder_state_conflict');
  } finally {
    await relay.close();
  }
});

test('控制: 录音端不回执时返回 recorder_no_response', async () => {
  const relay = await startRelay({ ackTimeoutMs: 300 });
  try {
    const { room, controller } = await setup(relay, { autoAck: false });
    const mark = controller.mark();
    const msg = controlMsg(room, { type: 'control_start' });
    delete msg.sessionId;
    controller.send(msg);
    const ack = await controller.waitFor((m) => m.type === 'control_ack' && m.controlId === msg.controlId, { from: mark, timeoutMs: 2000 });
    assert.equal(ack.accepted, false);
    assert.equal(ack.reason, 'recorder_no_response');
  } finally {
    await relay.close();
  }
});

test('控制: 录音端离线时返回 recorder_offline', async () => {
  const relay = await startRelay({ ackTimeoutMs: 800 });
  try {
    const { room, controller, recorder } = await setup(relay);
    recorder.close();
    await sleep(150);
    const mark = controller.mark();
    const msg = controlMsg(room, { type: 'control_start' });
    delete msg.sessionId;
    controller.send(msg);
    const ack = await controller.waitFor((m) => m.type === 'control_ack' && m.controlId === msg.controlId, { from: mark });
    assert.equal(ack.accepted, false);
    assert.equal(ack.reason, 'recorder_offline');
  } finally {
    await relay.close();
  }
});

test('控制: 录音端可本地拒绝（rejected_by_recorder）', async () => {
  const relay = await startRelay({ ackTimeoutMs: 800 });
  try {
    const room = await createRoomHttp(relay.url);
    const recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
    const controller = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'controller', token: room.controllerToken });
    await Promise.all([recorder.opened, controller.opened]);
    recorder.send({
      type: 'recorder_state', recorderState: 'idle', sessionId: null, segmentId: null,
      lastSeq: 0, timestamp: Date.now(),
    });
    await controller.waitType('status', { from: 1 });

    // 录音端监听 control 并明确拒绝
    recorder.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type !== 'control') return;
      recorder.send({
        type: 'control_ack', controlId: msg.controlId, accepted: false,
        reason: 'rejected_by_recorder', recorderState: 'idle', sessionId: null, segmentId: null,
      });
    });

    const mark = controller.mark();
    const msg = controlMsg(room, { type: 'control_start' });
    delete msg.sessionId;
    controller.send(msg);
    const ack = await controller.waitFor((m) => m.type === 'control_ack' && m.controlId === msg.controlId, { from: mark, timeoutMs: 2000 });
    assert.equal(ack.accepted, false);
    assert.equal(ack.reason, 'rejected_by_recorder');
  } finally {
    await relay.close();
  }
});
