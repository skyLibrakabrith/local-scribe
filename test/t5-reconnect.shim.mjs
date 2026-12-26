import { test } from '../lib/run-tests-shim.mjs';
import assert from 'node:assert/strict';
import { startRelay, createRoomHttp, Client, sleep } from './helpers.mjs';

test('断线重连: 查看端重连后补发历史，且状态恢复', async () => {
  const relay = await startRelay({ heartbeatMs: 500, historyLimit: 50 });
  try {
    const room = await createRoomHttp(relay.url);
    const recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
    await recorder.opened;
    recorder.send({
      type: 'recorder_state', recorderState: 'recording', sessionId: 's1',
      segmentId: 'g1', lastSeq: 0, asrEngine: 'mock-asr', timestamp: Date.now(),
    });

    // 产 5 条文本
    for (let i = 1; i <= 5; i += 1) {
      recorder.send({ type: 'text_final', sessionId: 's1', segmentId: 'g1', seq: i, text: `片段${i}`, timestamp: Date.now(), isFinal: true });
    }
    await sleep(150);

    // 查看端第一次连接
    const viewer1 = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    await viewer1.opened;
    const hist1 = await viewer1.waitType('history_sync');
    assert.equal(hist1.fragments.length, 5);
    viewer1.close();

    // 断开期间继续产生文本
    for (let i = 6; i <= 8; i += 1) {
      recorder.send({ type: 'text_final', sessionId: 's1', segmentId: 'g1', seq: i, text: `片段${i}`, timestamp: Date.now(), isFinal: true });
    }
    await sleep(150);

    // 重连：应收到全部 8 条，seq 完整
    const viewer2 = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    await viewer2.opened;
    const hist2 = await viewer2.waitType('history_sync');
    assert.equal(hist2.fragments.length, 8);
    assert.deepEqual(hist2.fragments.map((f) => f.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
    const statusMsg = await viewer2.waitFor((m) => m.type === 'status' && m.recorderState === 'recording', { timeoutMs: 2000 });
    assert.equal(statusMsg.recorderOnline, true);

    recorder.close();
    viewer2.close();
  } finally {
    await relay.close();
  }
});

test('断线重连: 录音端重连后上报 recorder_state，控制端看到正确状态', async () => {
  const relay = await startRelay({ heartbeatMs: 500 });
  try {
    const room = await createRoomHttp(relay.url);
    const controller = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'controller', token: room.controllerToken });
    await controller.opened;

    // 录音端第一次上线并切到 recording
    let recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
    await recorder.opened;
    recorder.send({
      type: 'recorder_state', recorderState: 'recording', sessionId: 's1', segmentId: 'g1', lastSeq: 3,
      timestamp: Date.now(),
    });
    await controller.waitFor((m) => m.type === 'status' && m.recorderState === 'recording', { timeoutMs: 2000 });

    // 录音端掉线
    recorder.close();
    const offline = await controller.waitFor(
      (m) => m.type === 'status' && m.recorderOnline === false,
      { timeoutMs: 2000, from: controller.mark() - 1 },
    );
    assert.equal(offline.recorderState, 'reconnecting');

    // 录音端重连并上报当前 sessionId/segmentId/lastSeq
    recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
    await recorder.opened;
    recorder.send({
      type: 'recorder_state', recorderState: 'stopped', sessionId: 's1', segmentId: 'g1', lastSeq: 7,
      timestamp: Date.now(),
    });
    const recovered = await controller.waitFor(
      (m) => m.type === 'status' && m.recorderState === 'stopped',
      { timeoutMs: 2000 },
    );
    assert.equal(recovered.recorderOnline, true);
    assert.equal(recovered.sessionId, 's1');
    assert.equal(recovered.segmentId, 'g1');
    assert.equal(recovered.lastSeq, 7);

    recorder.close();
    controller.close();
  } finally {
    await relay.close();
  }
});

test('多查看端: 三个查看端同时在线文本一致', async () => {
  const relay = await startRelay({ heartbeatMs: 500 });
  try {
    const room = await createRoomHttp(relay.url);
    const recorder = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'recorder' });
    await recorder.opened;
    recorder.send({
      type: 'recorder_state', recorderState: 'recording', sessionId: 's1', segmentId: 'g1', lastSeq: 0, timestamp: Date.now(),
    });
    await sleep(100);

    const viewers = [];
    for (let i = 0; i < 3; i += 1) {
      const v = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
      await v.opened;
      viewers.push(v);
    }
    await sleep(100);

    for (let i = 1; i <= 6; i += 1) {
      recorder.send({ type: 'text_final', sessionId: 's1', segmentId: 'g1', seq: i, text: `行${i}`, timestamp: Date.now(), isFinal: true });
    }
    await sleep(200);

    const views = viewers.map((v) =>
      v.messages.filter((m) => m.type === 'text_final').map((m) => `${m.seq}:${m.text}`).join('|'),
    );
    assert.equal(views[0], views[1]);
    assert.equal(views[1], views[2]);
    assert.equal(views[0], '1:行1|2:行2|3:行3|4:行4|5:行5|6:行6');

    recorder.close();
    viewers.forEach((v) => v.close());
  } finally {
    await relay.close();
  }
});
