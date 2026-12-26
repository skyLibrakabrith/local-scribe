import { test } from '../lib/run-tests-shim.mjs';
import assert from 'node:assert/strict';
import { TranscriptStore, exportText } from '../relay/public/app.js';

test('查看端文本流水线: 乱序到达按 seq 排序、重复 seq 覆盖、续录分段', () => {
  const store = new TranscriptStore();
  // 乱序到达
  store.upsert({ sessionId: 's1', segmentId: 'g1', seq: 3, text: '第三句', timestamp: 1000, isFinal: true });
  store.upsert({ sessionId: 's1', segmentId: 'g1', seq: 1, text: '第一句', timestamp: 900, isFinal: true });
  store.upsert({ sessionId: 's1', segmentId: 'g1', seq: 2, text: '第二句', timestamp: 950, isFinal: true });
  // 临时文本被最终文本覆盖（同一 seq）
  store.upsert({ sessionId: 's1', segmentId: 'g1', seq: 2, text: '第二句改', timestamp: 960, isFinal: true });
  // 续录：同一会话新建 segment
  store.upsert({ sessionId: 's1', segmentId: 'g2', seq: 4, text: '续录第一句', timestamp: 2000, isFinal: true });

  const view = store.view();
  assert.equal(view.length, 1, '一个会话');
  const [seg1, seg2] = view[0].segments;
  assert.equal(seg1.segmentId, 'g1');
  assert.deepEqual(seg1.fragments.map((f) => f.seq), [1, 2, 3], '按 seq 升序');
  assert.equal(seg1.fragments[1].text, '第二句改', '重复 seq 取最新');
  assert.equal(seg2.segmentId, 'g2');
  assert.deepEqual(seg2.fragments.map((f) => f.seq), [4]);
  assert.equal(store.total, 4, '去重后的总片段数');
  assert.equal(store.lastSeq, 4);
});

test('查看端导出: Markdown / TXT 包含 seq、时间与续录分段标记', () => {
  const store = new TranscriptStore();
  store.upsert({ sessionId: 's1', segmentId: 'g1', seq: 1, text: '甲', timestamp: 1000, isFinal: true });
  store.upsert({ sessionId: 's1', segmentId: 'g2', seq: 2, text: '乙', timestamp: 2000, isFinal: true });

  const md = exportText(store, 'md', 'TEST01');
  assert.match(md, /# LocalScribe 转写文本/);
  assert.match(md, /TEST01/);
  assert.match(md, /### 片段 `g1`/);
  assert.match(md, /### 片段 `g2`/);
  assert.match(md, /`#1`/);
  assert.match(md, /`#2`/);

  const txt = exportText(store, 'txt', 'TEST01');
  assert.match(txt, /--- segment g1/);
  assert.match(txt, /--- segment g2/);
  assert.match(txt, /#1 甲/);
});

test('查看端流水线: 忽略字段不完整的片段（不崩溃）', () => {
  const store = new TranscriptStore();
  assert.doesNotThrow(() => {
    store.upsert({ sessionId: 's1', segmentId: 'g1', seq: 'x', text: '坏数据', timestamp: 1, isFinal: true });
    store.upsert({ segmentId: 'g1', seq: 1, text: '缺会话', timestamp: 1, isFinal: true });
    store.upsert({});
  });
  assert.equal(store.total, 0);
  assert.deepEqual(store.view(), []);
});
