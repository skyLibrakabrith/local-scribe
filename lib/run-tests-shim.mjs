/**
 * 极简 node:test 垫片（无 npm 环境下的替代实现）
 *
 * 为什么需要：本项目的目标环境（手机 Termux / 精简容器）里 `node --test`
 * 可能因为包装脚本参数解析而不可用。这个垫片只实现本项目用到的 API：
 *   test(name, fn) / assert(deepEqual, equal, ok, notEqual, match, rejects, throws)
 * 但它**不改变测试语义**：在标准 Node 环境下请直接用 `node test/tX.test.mjs`。
 */
import { isDeepStrictEqual } from 'node:util';

const queue = [];
let currentSuite = [];

export function test(name, fn) {
  queue.push({ name, fn });
}

export function describe(name, fn) {
  currentSuite.push(name);
  fn();
  currentSuite.pop();
}

class AssertionError extends Error {
  constructor(message, actual, expected) {
    super(message);
    this.name = 'AssertionError';
    this.actual = actual;
    this.expected = expected;
  }
}

const assert = function assert(value, message) {
  if (!value) throw new AssertionError(message ?? `期望值为真，实际是 ${value}`);
};

function fmt(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

assert.equal = (a, b, msg) => {
  if (a != b) throw new AssertionError(msg ?? `期望 ${fmt(a)} === ${fmt(b)}`, a, b);
};
assert.notEqual = (a, b, msg) => {
  if (a == b) throw new AssertionError(msg ?? `期望 ${fmt(a)} !== ${fmt(b)}`, a, b);
};
assert.strictEqual = (a, b, msg) => {
  if (!Object.is(a, b)) throw new AssertionError(msg ?? `期望 ${fmt(a)} === ${fmt(b)}`, a, b);
};
assert.deepEqual = (a, b, msg) => {
  if (!isDeepStrictEqual(a, b)) {
    throw new AssertionError(msg ?? `期望深度相等`, a, b);
  }
};
assert.ok = (v, msg) => assert(v, msg);
assert.match = (str, re, msg) => {
  if (!re.test(str)) throw new AssertionError(msg ?? `期望 ${fmt(str)} 匹配 ${re}`, str, re);
};
assert.throws = async (fn, msg) => {
  try {
    await fn();
  } catch {
    return;
  }
  throw new AssertionError(msg ?? '期望抛出异常', null, null);
};
assert.rejects = assert.throws;

export default assert;

const stats = { passed: 0, failed: 0 };
let failureReport = [];

async function main() {
  for (const t of queue) {
    const started = Date.now();
    try {
      await t.fn();
      stats.passed += 1;
      console.log(`✔ ${t.name} (${Date.now() - started}ms)`);
    } catch (err) {
      stats.failed += 1;
      console.log(`✖ ${t.name} (${Date.now() - started}ms)`);
      failureReport.push(`\n✖ ${t.name}\n  ${err?.name ?? 'Error'}: ${err?.message ?? err}\n  实际: ${fmt(err?.actual)}\n  期望: ${fmt(err?.expected)}`);
    }
  }
  console.log(`\nℹ tests ${queue.length}`);
  console.log(`ℹ pass ${stats.passed}`);
  console.log(`ℹ fail ${stats.failed}`);
  if (failureReport.length) console.log(failureReport.join('\n'));
  process.exit(stats.failed ? 1 : 0);
}

// 测试文件的 test() 在模块顶层同步注册；把队列执行排到所有模块求值之后（最后一个宏任务）
setTimeout(() => {
  main().catch((e) => {
    console.error('runner error', e);
    process.exit(1);
  });
}, 0);
