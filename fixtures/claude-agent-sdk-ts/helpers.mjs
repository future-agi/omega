import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { events, genericFailure } from '../../packages/bridge-runtime-node/tests/helpers.mjs';
export { genericFailure };
export const fixture = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(fixture, '../..');
export const packageRoot = path.join(root, 'packages/bridge-runtime-node');
export const hash = text => createHash('sha256').update(text).digest('hex');
export const declaration = (extra = {}) => ({ framework: 'claude-agent-sdk', module: './agent.ts', export: 'options', ...extra });
export const options = { model: 'claude-opus-5-5', tools: [], systemPrompt: 'TS_CONFIGURED_SYSTEM_ONLY', settingSources: [], strictMcpConfig: true, permissionMode: 'dontAsk', includePartialMessages: false };
export const source = value => `export const options = ${JSON.stringify(value)};\nexport const other = options;\n`;
export async function scratch(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-ts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
export async function project(t, { rows = [declaration()], value = options, sdk = false } = {}) {
  const dir = await scratch(t);
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', ...(rows === undefined ? {} : { omega: { agents: rows } }) }));
  await writeFile(path.join(dir, 'agent.ts'), source(value));
  if (sdk) await symlink(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
}
export async function setRows(dir, rows) {
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', omega: { agents: rows } }));
}
export async function loadRegistry() { return import(new URL('../../packages/bridge-runtime-node/src/registry.mjs', import.meta.url)); }
export async function selected(t) {
  const registry = await loadRegistry();
  const adapters = await registry.loadAdapters();
  const dir = await project(t);
  const catalog = await registry.discover(dir, adapters);
  assert.ok(catalog.has('agent.options'), 'CONFIGURED_SELECTION_MISSING');
  return { registry, adapters, dir, catalog };
}
async function port() {
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const number = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return number;
}
async function waitFor(check, timeout, code) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await delay(25); }
  assert.fail(code);
}
export async function child(t, dir, data, endpoint) {
  await mkdir(data, { recursive: true, mode: 0o700 });
  const number = await port();
  const token = 'synthetic-ts-bridge-only';
  const processChild = spawn(process.execPath, [path.join(packageRoot, 'src/runtime.mjs')], {
    cwd: dir, detached: true, stdio: ['ignore', 'ignore', 'ignore'],
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: dir,
      OMEGA_BRIDGE_PROTOCOL: 'omega-bridge/1', OMEGA_BRIDGE_PORT: String(number), OMEGA_BRIDGE_TOKEN: token,
      OMEGA_BRIDGE_DATA: data, ANTHROPIC_API_KEY: 'synthetic-ts-model-only',
      ...(endpoint ? { ANTHROPIC_BASE_URL: endpoint } : {}) },
  });
  let exited = false;
  processChild.once('exit', () => { exited = true; });
  processChild.on('error', () => { exited = true; });
  const groupAlive = () => { try { process.kill(-processChild.pid, 0); return true; } catch (e) { if (e.code === 'ESRCH') return false; throw e; } };
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    if (groupAlive()) process.kill(-processChild.pid, 'SIGTERM');
    try { await waitFor(async () => exited && !groupAlive(), 5000, 'CHILD_CLEANUP_FAILED'); stopped = true; }
    catch { if (groupAlive()) process.kill(-processChild.pid, 'SIGKILL'); throw new Error('CHILD_CLEANUP_FAILED'); }
  };
  t.after(stop);
  const http = (route, body) => fetch(`http://127.0.0.1:${number}/omega-bridge/v1/${route}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(body === undefined ? 1000 : 90000),
  });
  await waitFor(async () => { if (exited) assert.fail('CHILD_START_FAILED'); try { return (await http('health')).status === 200; } catch { return false; } }, 10000, 'CHILD_READY_TIMEOUT');
  const describe = async () => (await (await http('describe')).json()).entries;
  const run = async (input, override = {}) => {
    const body = { runId: 'run', entryId: 'agent.options', threadId: 'thread', input, previous: null, history: [], resume: null, traceparent: '', contentLane: true, ...override };
    const frames = [];
    for await (const frame of events(await http('runs', body))) frames.push(frame);
    return frames;
  };
  const idle = async () => waitFor(async () => (await readFile(`/proc/${processChild.pid}/task/${processChild.pid}/children`, 'utf8')).trim() === '', 5000, 'SDK_CHILD_REMAINS');
  return { describe, run, stop, idle, pid: processChild.pid, data, dir, http };
}
export async function model(t, { serviceFile = path.join(fixture, 'model_service.py'), readyTimeoutMs = 5000, onSpawn = () => {} } = {}) {
  const processModel = spawn('/usr/bin/python3', ['-I', '-B', serviceFile], {
    cwd: '/tmp', env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: processModel.stdout }), pending = [];
  let active = true, started = false, failure, shutdown;
  const fail = () => {
    failure ??= new Error('MODEL_START_FAILED');
    for (const waiter of pending.splice(0)) waiter.reject(failure);
  };
  const ended = new Promise(resolve => processModel.once('close', () => { active = false; fail(); resolve(); }));
  processModel.on('error', fail);
  processModel.stdin.on('error', fail);
  lines.on('line', line => {
    try { const value = JSON.parse(line); pending.shift()?.resolve(value); }
    catch { fail(); }
  });
  const next = () => failure ? Promise.reject(failure) : new Promise((resolve, reject) => pending.push({ resolve, reject }));
  const stop = () => shutdown ??= (async () => {
    try {
      if (active) processModel.stdin.end();
      if (!await Promise.race([ended.then(() => true), delay(3000, false)])) {
        processModel.kill('SIGKILL');
        if (!await Promise.race([ended.then(() => true), delay(1000, false)])) throw new Error('MODEL_STOP_FAILED');
      }
    } finally { lines.close(); processModel.stdin.destroy(); processModel.stdout.destroy(); }
  })();
  const metrics = async () => {
    const answer = next(); processModel.stdin.write('metrics\n');
    return Promise.race([answer, delay(2000).then(() => { throw new Error('MODEL_METRICS_FAILED'); })]);
  };
  t.after(async () => {
    try {
      if (started) {
        if (!active) throw new Error('MODEL_STOP_FAILED');
        t.diagnostic('TS_MODEL_METRICS ' + JSON.stringify({ id: t.name, counts: await metrics() }));
      }
    } finally { await stop(); }
  });
  try {
    onSpawn(processModel);
    const ready = await Promise.race([next(), delay(readyTimeoutMs).then(() => { throw new Error('MODEL_START_FAILED'); })]);
    assert.equal(ready.kind, 'ready');
    started = true;
    return { endpoint: `http://127.0.0.1:${ready.port}`, metrics };
  } catch (error) {
    if (active) processModel.kill('SIGTERM');
    await stop();
    throw error;
  }
}
export async function setup(t) {
  await selected(t); // Semantic RED prerequisite before provider/runtime work.
  const service = await model(t);
  const dir = await project(t, { sdk: true });
  const data = await scratch(t);
  const runtime = await child(t, dir, data, service.endpoint);
  assert.equal((await runtime.describe())[0]?.framework, '@anthropic-ai/claude-agent-sdk');
  return { service, dir, data, runtime };
}
export function success(frames, marker, turns, lane = true) {
  assert.equal(frames.at(-1)?.kind, 'final', 'EXPECTED_SUCCESS_TERMINAL');
  assert.deepEqual(Object.keys(frames.at(-1).payload), ['output']);
  assert.deepEqual(JSON.parse(frames.at(-1).payload.output), { first_marker: marker, user_turns: turns });
  assert.deepEqual(frames.map(frame => frame.kind), lane ? ['message', 'final'] : ['final']);
  if (lane) assert.equal(frames[0].payload.text, frames.at(-1).payload.output);
}
export const stateDir = (data, entry = 'agent.options', thread = 'thread') => path.join(data, 'adapters', hash(entry), 'threads', hash(thread));
export async function nativeMetadata(data, entry, thread) {
  const dir = stateDir(data, entry, thread);
  const pointer = JSON.parse(await readFile(path.join(dir, 'session.json'), 'utf8'));
  assert.deepEqual(Object.keys(pointer), ['session_id']);
  assert.match(pointer.session_id, /^[A-Za-z0-9_-]{1,128}$/);
  const projects = path.join(dir, 'config/projects');
  const matches = [];
  for (const item of await readdir(projects, { withFileTypes: true })) {
    if (!item.isDirectory() || item.isSymbolicLink()) continue;
    const file = path.join(projects, item.name, `${pointer.session_id}.jsonl`);
    try { const info = await stat(file); if (info.isFile() && info.size > 0) matches.push(file); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  assert.equal(matches.length, 1, 'ACTUAL_NATIVE_SESSION_FILE_REQUIRED');
  return { dir, pointer, file: matches[0] }; // File contents are never read.
}
export async function copySdkOnly(dir) {
  const sdk = path.join(dir, 'node_modules/@anthropic-ai/claude-agent-sdk');
  await mkdir(path.dirname(sdk), { recursive: true });
  await cp(path.join(fixture, 'node_modules/@anthropic-ai/claude-agent-sdk'), sdk, { recursive: true });
  return sdk;
}
