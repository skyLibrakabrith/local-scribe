import { test } from '../lib/run-tests-shim.mjs';
import assert from 'node:assert/strict';
import { startRelay, createRoomHttp, Client } from './helpers.mjs';

test('WS: 加入房间、广播文本片段、历史补发', async () => {
  const relay = await startRelay();
  try {
    const room = await createRoomHttp(relay.url);
    const recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
    const viewerA = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    const viewerB = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    await Promise.all([recorder.opened, viewerA.opened, viewerB.opened]);

    const welcome = await recorder.waitType('welcome');
    assert.equal(welcome.roomId, room.roomId);
    assert.equal(welcome.role, 'recorder');

    // 录音端上报会话/片段
    recorder.send({
      type: 'recorder_state',
      recorderState: 'recording',
      sessionId: 's1',
      segmentId: 'g1',
      lastSeq: 0,
      asrEngine: 'mock-asr',
      timestamp: Date.now(),
    });
    const statusMsg = await viewerA.waitType('status', { from: 2 });
    assert.equal(statusMsg.recorderState, 'recording');
    assert.equal(statusMsg.recorderOnline, true);

    // 发文本
    const mark = viewerA.mark();
    recorder.send({
      type: 'text_final', sessionId: 's1', segmentId: 'g1', seq: 1,
      text: '你好，世界', timestamp: Date.now(), isFinal: true,
    });

    const gotA = await viewerA.waitFor((m) => m.type === 'text_final', { from: mark });
    const gotB = await viewerB.waitFor((m) => m.type === 'text_final', { from: 0 });
    assert.equal(gotA.text, '你好，世界');
    assert.equal(gotB.text, '你好，世界');
    assert.equal(gotA.seq, 1);
    assert.equal(gotA.sessionId, 's1');
    assert.equal(gotA.segmentId, 'g1');
    assert.equal(gotA.isFinal, true);
    assert.equal(typeof gotA.timestamp, 'number');

    // 新查看端加入 -> 立刻收到历史补发
    const viewerC = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    await viewerC.opened;
    const hist = await viewerC.waitType('history_sync');
    assert.equal(hist.fragments.length, 1);
    assert.equal(hist.fragments[0].text, '你好，世界');
    assert.equal(hist.fragments[0].seq, 1);

    // HTTP 历史接口一致
    const http = await (await fetch(`${relay.url}/api/rooms/${room.roomId}/history`)).json();
    assert.equal(http.total, 1);
    assert.equal(http.fragments[0].text, '你好，世界');

    recorder.close();
    viewerA.close();
    viewerB.close();
    viewerC.close();
  } finally {
    await relay.close();
  }
});

test('WS: 录音端离线后查看端收到 recorderOnline=false', async () => {
  const relay = await startRelay();
  try {
    const room = await createRoomHttp(relay.url);
    const recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
    const viewer = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    await Promise.all([recorder.opened, viewer.opened]);

    recorder.send({
      type: 'recorder_state', recorderState: 'recording', sessionId: 's1',
      segmentId: 'g1', lastSeq: 0, timestamp: Date.now(),
    });
    await viewer.waitType('status', { from: 2 });
    const mark = viewer.mark();
    recorder.close();
    const off = await viewer.waitFor((m) => m.type === 'status' && m.recorderOnline === false, { from: mark, timeoutMs: 3000 });
    assert.equal(off.recorderOnline, false);
    assert.equal(off.recorderState, 'reconnecting');
    viewer.close();
  } finally {
    await relay.close();
  }
});

test('WS: 校验失败的文本片段被拒绝且不落库', async () => {
  const relay = await startRelay();
  try {
    const room = await createRoomHttp(relay.url);
    const recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
    const viewer = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    await Promise.all([recorder.opened, viewer.opened]);

    const mark = recorder.mark();
    recorder.send({ type: 'text_final', sessionId: 's1', segmentId: 'g1', seq: 0, text: 'x', timestamp: Date.now(), isFinal: true });
    const err = await recorder.waitFor((m) => m.type === 'error', { from: mark });
    assert.equal(err.reason, 'invalid_seq');

    const hist = await (await fetch(`${relay.url}/api/rooms/${room.roomId}/history`)).json();
    assert.equal(hist.total, 0);

    // 查看端角色不能发送文本
    const markV = viewer.mark();
    viewer.send({ type: 'text_final', sessionId: 's1', segmentId: 'g1', seq: 1, text: 'hack', timestamp: Date.now(), isFinal: true });
    const errV = await viewer.waitFor((m) => m.type === 'error', { from: markV });
    assert.equal(errV.reason, 'text_from_non_recorder');

    recorder.close();
    viewer.close();
  } finally {
    await relay.close();
  }
});
