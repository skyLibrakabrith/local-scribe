#!/usr/bin/env node
/**
 * LocalScribe 命令行工具（零依赖）
 *
 *   node bin/localscribe.mjs room [--ttl-hours 24]
 *   node bin/localscribe.mjs mock-recorder --room <roomCode>
 *   node bin/localscribe.mjs history <roomId>
 *   node bin/localscribe.mjs health
 *   node bin/localscribe.mjs selftest
 */
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockAsr } from '../shared/mock-asr.mjs';
import { createRecorderClient } from '../recorder/recorder-client.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const cmd = args[0] ?? 'help';

function flag(name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = args[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const BASE = flag('base', process.env.LOCALSCRIBE_BASE ?? 'http://127.0.0.1:8787');
const WS_BASE = BASE.replace(/^http/, 'ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 选中一个可执行的 node（Android/Termux 下 process.execPath 可能是 linker64） */
function nodeBin() {
  const candidates = [process.env.NODE_BIN, '/data/data/com.dshmobile.shell/files/usr/bin/node', '/usr/bin/node', '/usr/local/bin/node', process.execPath].filter(Boolean);
  for (const c of candidates) {
    try {
      accessSync(c, constants.X_OK);
      if (!/linker64$/.test(c)) return c;
    } catch {
      /* next */
    }
  }
  return process.execPath;
}

async function api(path, init) {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(body)}`);
  return body;
}

async function cmdRoom() {
  const ttlHours = Number(flag('ttl-hours', 24));
  const room = await api('/api/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ttlMs: ttlHours * 3600 * 1000 }),
  });
  console.log('房间已创建：');
  console.log(`  roomId          ${room.roomId}`);
  console.log(`  roomCode        ${room.roomCode}`);
  console.log(`  controllerToken ${room.controllerToken}`);
  console.log(`  查看端   ${BASE}/?room=${room.roomCode}&role=viewer`);
  console.log(`  控制端   ${BASE}/?room=${room.roomCode}&role=controller`);
  console.log(`  录音端   ${BASE}/?room=${room.roomCode}&role=recorder`);
  console.log(`\n提示：录音端可直接用浏览器打开上面的录音端地址，或用 node bin/localscribe.mjs mock-recorder --room ${room.roomCode} --room-id ${room.roomId}`);
}

async function cmdMockRecorder() {
  const roomCode = String(flag('room', ''));
  const roomId = String(flag('room-id', ''));
  if (!roomCode && !roomId) throw new Error('需要 --room <roomCode> 或 --room-id <roomId>');
  const interval = Number(flag('interval', 250));

  // 优先用 --room-id；否则从诊断接口反查 roomId
  let useRoomId = roomId;
  if (!useRoomId) {
    const conns = await api('/api/connections').catch(() => ({ rooms: [] }));
    for (const r of conns.rooms ?? []) {
      const info = await api(`/api/rooms/${r.roomId}`);
      if (info.roomCode === roomCode) {
        useRoomId = info.roomId;
        break;
      }
    }
  }
  if (!useRoomId) throw new Error(`找不到房间 ${roomCode || roomId}：请确认中继服务运行中且房间未过期`);

  const engine = createMockAsr({ intervalMs: interval, partialCount: 1 });
  const client = createRecorderClient({
    wsUrl: `${WS_BASE}/ws?room=${useRoomId}&role=recorder`,
    roomId: useRoomId,
    engine,
    device: 'mock-recorder-cli',
    onStateChange: (s) => console.log(`[state] ${s}`),
    onText: (f) => console.log(f.isFinal ? `[#${f.seq}] ${f.text}` : `[#${f.seq}] 临时: ${f.text}`),
  });
  client.connect();
  await sleep(300);
  console.log(`[mock-recorder] 已连接房间 ${roomCode || useRoomId}（${useRoomId}）`);
  await client.startRecording();
  console.log('[mock-recorder] 持续运行中，Ctrl+C 结束');
  process.on('SIGINT', async () => {
    await client.stopRecording();
    await sleep(200);
    client.close();
    process.exit(0);
  });
}

async function cmdHistory() {
  const roomId = args[1];
  if (!roomId) throw new Error('需要 roomId');
  const sessionId = flag('session', '');
  const data = await api(`/api/rooms/${roomId}/history${sessionId ? `?sessionId=${sessionId}` : ''}`);
  for (const f of data.fragments) {
    const t = new Date(f.timestamp).toISOString().slice(11, 19);
    console.log(`[${t}] #${f.seq} ${f.segmentId} ${f.isFinal ? '' : '(临时) '}${f.text}`);
  }
  console.log(`\n共 ${data.total} 条文本片段（全部属于 session ${data.fragments[0]?.sessionId ?? '-'}）`);
}

async function cmdHealth() {
  console.log(JSON.stringify(await api('/api/health'), null, 2));
}

async function cmdSelftest() {
  console.log('=== LocalScribe 自检 ===');
  const port = 8800 + Math.floor(Math.random() * 100);
  const child = spawn(nodeBin(), [join(ROOT, 'relay', 'server.mjs')], {
    env: { ...process.env, PORT: String(port), LOCALSCRIBE_MEMORY: '1', HOST: '127.0.0.1' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i += 1) {
    try {
      await fetch(`${base}/api/health`);
      break;
    } catch {
      await sleep(100);
    }
  }
  try {
    const room = await (await fetch(`${base}/api/rooms`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json();
    console.log(`1. 中继服务就绪，房间 ${room.roomCode}`);
    const engine = createMockAsr({ intervalMs: 120, partialCount: 1 });
    const rec = createRecorderClient({
      wsUrl: `ws://127.0.0.1:${port}/ws?room=${room.roomId}&role=recorder`,
      roomId: room.roomId, engine, device: 'selftest',
    });
    rec.connect();
    await sleep(300);
    await rec.startRecording();
    console.log('2. 录音端已开始本地转写（mock-asr，不涉及音频传输）');
    await sleep(900);
    await rec.stopRecording();
    await sleep(200);
    const hist = await (await fetch(`${base}/api/rooms/${room.roomId}/history`)).json();
    console.log(`3. 文本片段 ${hist.total} 条，session=${hist.fragments[0]?.sessionId ?? '-'}`);
    const health = await (await fetch(`${base}/api/health`)).json();
    console.log(`4. 音频(二进制)帧计数 = ${health.stats.binaryFrames}（必须为 0）`);
    console.log(health.stats.binaryFrames === 0 && hist.total > 0 ? '✅ 自检通过' : '❌ 自检失败');
    rec.close();
  } finally {
    child.kill();
  }
}

const COMMANDS = {
  room: cmdRoom,
  'mock-recorder': cmdMockRecorder,
  history: cmdHistory,
  health: cmdHealth,
  selftest: cmdSelftest,
};

try {
  if (cmd === 'help' || !COMMANDS[cmd]) {
    console.log(`LocalScribe CLI

用法：node bin/localscribe.mjs <命令> [选项]

命令：
  room             创建房间（输出 roomId / roomCode / controllerToken 与三种页面地址）
  mock-recorder    启动模拟录音端（本地 mock ASR，只发文本、不发音频）
  history <id>     查看房间文本历史
  health           中继服务健康状态（含二进制帧计数）
  selftest         一键冒烟自检

全局选项：
  --base <url>     中继服务地址，默认 ${BASE}
`);
    process.exit(cmd === 'help' ? 0 : 1);
  }
  await COMMANDS[cmd]();
} catch (err) {
  console.error('错误:', err.message);
  process.exit(1);
}
