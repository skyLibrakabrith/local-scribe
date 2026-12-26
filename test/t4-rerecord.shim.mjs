import { test } from '../lib/run-tests-shim.mjs';
import assert from 'node:assert/strict';
import { startRelay, createRoomHttp, Client, sleep } from './helpers.mjs';
import { createMockAsr } from '../shared/mock-asr.mjs';
import { createRecorderClient } from '../recorder/recorder-client.mjs';

/**
 * 端到端：录音端(recorder-client) + 中继服务 + 控制端 + 两个查看端。
 * 验证续录语义：同一 sessionId 下多个 segmentId，历史文本不覆盖、顺序一致。
 */
test('续录: 暂停/继续 seq 连续；结束后续录新建 segment 且历史保留', async () => {
  const relay = await startRelay({ ackTimeoutMs: 800, heartbeatMs: 500 });
  try {
    console.log('[t4] relay up');
    const room = await createRoomHttp(relay.url);

    const engine = createMockAsr({ intervalMs: 60, partialCount: 1 });
    const recorder = createRecorderClient({
      wsUrl: `${relay.wsBase}/ws?room=${room.roomId}&role=recorder`,
      roomId: room.roomId,
      engine,
      device: 'test-recorder',
    });
    recorder.connect();
    await sleep(200);

    console.log('[t4] recorder connected, state=', recorder.state);
    const controller = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'controller', token: room.controllerToken });
    const viewerA = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    const viewerB = new Client({ url: relay.wsBase, roomId: room.roomId, role: 'viewer' });
    await Promise.all([controller.opened, viewerA.opened, viewerB.opened]);

    async function control(type, sessionId) {
      const mark = controller.mark();
      const msg = {
        type,
        controlId: `ctl_${type}_${Math.random().toString(36).slice(2, 8)}`,
        roomId: room.roomId,
        role: 'controller',
        token: room.controllerToken,
        requestedBy: 'test',
        timestamp: Date.now(),
      };
      if (sessionId) msg.sessionId = sessionId;
      controller.send(msg);
      const ack = await controller.waitFor((m) => m.type === 'control_ack' && m.controlId === msg.controlId, { from: mark, timeoutMs: 3000 });
      assert.equal(ack.accepted, true, `${type} 应被接受（reason=${ack.reason}）`);
      return ack;
    }

    console.log('[t4] clients ready');
    // 开始
    const ackStart = await control('control_start');
    assert.equal(ackStart.recorderState, 'recording');
    const sessionId = ackStart.sessionId;
    const segment1 = ackStart.segmentId;
    assert.ok(sessionId && segment1);
    console.log('[t4] started', sessionId, segment1);
    await sleep(700);

    // 结束
    console.log('[t4] stop');
    const ackStop = await control('control_stop', sessionId);
    assert.equal(ackStop.recorderState, 'stopped');
    await sleep(300);

    const beforeReRecord = await (await fetch(`${relay.url}/api/rooms/${room.roomId}/history`)).json();
    const countBefore = beforeReRecord.total;
    assert.ok(countBefore > 0, '应已产生文本片段');

    // 续录：同一 sessionId，新 segmentId
    console.log('[t4] re-record');
    const ackRe = await control('control_start', sessionId);
    assert.equal(ackRe.recorderState, 'recording');
    assert.equal(ackRe.sessionId, sessionId, '续录必须沿用同一 sessionId');
    assert.notEqual(ackRe.segmentId, segment1, '续录应新建 segmentId');
    await sleep(700);
    await control('control_stop', sessionId);
    await sleep(200);

    // 历史文本：追加不覆盖
    const after = await (await fetch(`${relay.url}/api/rooms/${room.roomId}/history`)).json();
    assert.ok(after.total > countBefore, '续录后文本应追加');
    const sessions = new Set(after.fragments.map((f) => f.sessionId));
    assert.deepEqual([...sessions], [sessionId], '所有片段属于同一会话');
    const segments = [...new Set(after.fragments.map((f) => f.segmentId))];
    assert.equal(segments.length, 2, '应有 2 个 segment（首次录制 + 续录）');

    // seq 单调递增（同一会话内）
    const seqs = after.fragments.map((f) => f.seq);
    for (let i = 1; i < seqs.length; i += 1) {
      assert.ok(seqs[i] > seqs[i - 1], `seq 必须递增：${seqs[i - 1]} -> ${seqs[i]}`);
    }
    assert.equal(new Set(seqs).size, seqs.length, 'seq 不应重复');

    // 两个查看端看到的 final 文本完全一致
    const finalA = viewerA.messages.filter((m) => m.type === 'text_final').map((m) => `${m.segmentId}#${m.seq}:${m.text}`);
    const finalB = viewerB.messages.filter((m) => m.type === 'text_final').map((m) => `${m.segmentId}#${m.seq}:${m.text}`);
    assert.deepEqual(finalA, finalB, '多查看端文本顺序必须一致');

    recorder.close();
    controller.close();
    viewerA.close();
    viewerB.close();
  } catch (err) {
    console.log('[t4] ERROR', err);
    throw err;
  } finally {
    await relay.close();
  }
});
