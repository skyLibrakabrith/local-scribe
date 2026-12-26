#!/usr/bin/env node
/**
 * 轻量测试运行器：逐个执行 test/t*.test.mjs 子进程并汇总。
 * 用途：本项目的目标环境（手机 Termux / 精简容器）可能没有可用的 `node --test`，
 * 也避免 node:test 在多文件下的并发与进程退出问题。
 *
 * 用法：node lib/run-tests.mjs [过滤子串]
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 在 Android/Termux 环境里 process.execPath 可能是 linker64，这里选一个能用的 node 可执行文件 */
function resolveNode() {
  const candidates = [
    process.env.NODE_BIN,
    '/data/data/com.dshmobile.shell/files/usr/bin/node',
    '/usr/bin/node',
    '/usr/local/bin/node',
    process.execPath,
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      accessSync(c, constants.X_OK);
      if (!/linker64$/.test(c)) return c;
    } catch {
      /* 试下一个 */
    }
  }
  return process.execPath;
}
const NODE = resolveNode();
const filter = process.argv[2] ?? '';
const files = readdirSync(join(ROOT, 'test'))
  .filter((f) => f.endsWith('.test.mjs') && f.includes(filter))
  .sort();

let failed = 0;
let passed = 0;
const failedFiles = [];

for (const file of files) {
  const started = Date.now();
  // 垫片版测试文件（把 node:test 换成 lib/run-tests-shim.mjs），兼容没有 npm / node --test 的环境
  const shimFile = join(ROOT, 'test', file.replace(/\.test\.mjs$/, '.shim.mjs'));
  const target = existsSync(shimFile) ? shimFile : join(ROOT, 'test', file);
  const res = spawnSync(NODE, [target], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, LOCALSCRIBE_MEMORY: '1' },
  });
  const ms = Date.now() - started;
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const passMatches = out.match(/(?:ℹ pass|^pass) (\d+)/m);
  const failMatches = out.match(/(?:ℹ fail|^fail) (\d+)/m);
  const p = Number(passMatches?.[1] ?? 0);
  const f = Number(failMatches?.[1] ?? 0);
  passed += p;
  failed += f;
  if (!passMatches && !failMatches) {
    console.log(`  ⚠ 子进程未产生测试输出（status=${res.status}）：${out.trim().split('\n').slice(-1)[0] ?? ''}`);
  }
  const status = (res.status === 0 || f === 0) && f === 0 ? '✔' : '✖';
  console.log(`${status} ${file}  (${p} passed, ${f} failed, ${ms}ms)`);
  if (status === '✖') {
    failedFiles.push(file);
    console.log(out.split('\n').filter((l) => /✖|Error|Assertion|actual|expected/.test(l)).slice(0, 12).join('\n'));
  }
}

console.log(`\n合计: ${passed} passed, ${failed} failed, ${files.length} 个测试文件`);
if (failedFiles.length) {
  console.log(`失败文件: ${failedFiles.join(', ')}`);
  process.exit(1);
}
