import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const here = fileURLToPath(new URL('.', import.meta.url));
const project = process.env.MASTRA_PROOF_PROJECT, runtime = process.env.MASTRA_PROOF_RUNTIME;
const out = process.env.MASTRA_PROOF_OUTPUT;
const api = '/omega-bridge/v1';
const expectedOutput = 'NATIVE_WEATHER_OUTPUT: sunny, 21 C.';
const protectedFiles = {
  'project/src/mastra/agents/weather-agent.ts': '612b713aaefb325c2e576b6f4c46fd052b3ee4f914d79ba87d2931b9bb1fa0ad',
  'project/src/mastra/tools/weather-tool.ts': '5c3afc201d0f59f91ab0b05272f4af21daff479b0b95a97ac3bbaad88ffa6aa9',
  'project/package.json': 'f44469f014db61d4f4cfc35792572fcda437eb5662c42ac674004824b7aee6f2',
  'PROVENANCE.json': '40619024bc1413849ec9552182786545febe06c386b467da178c2a0bfdf6abd1',
};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function sourceCheck() {
  const hashes = {};
  for (const [relative, expected] of Object.entries(protectedFiles)) {
    const file = relative.startsWith('project/') ? join(project, relative.slice(8)) : join(project, '..', relative);
    hashes[relative] = digest(await readFile(file));
    assert.equal(hashes[relative], expected, 'Protected source hash changed');
  }
  for (const [name, expected] of Object.entries({
    'runtime.mjs': 'db161d6927a94b5855bf4f07768c7a3418f1c56bb3a57d7c3b96c3d0238472a7',
    'registry.mjs': '9a5436951b3ecc215fb4ca0a9b3f43e7667e054a4b40952789360c8c85e9e02f',
  })) {
    hashes[name] = digest(await readFile(join(runtime, 'src', name)));
    assert.equal(hashes[name], expected, 'Released runtime/registry changed');
  }
  return hashes;
}
async function bounded(promise, milliseconds, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  })]); } finally { clearTimeout(timer); }
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
async function start(t, name, dataDir, record) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const port = await freePort(), token = randomBytes(24).toString('hex');
  const observations = join(out, `${name}-observations.jsonl`);
  const stdout = createWriteStream(join(out, `${name}-child.stdout.raw.log`), { flags: 'wx', mode: 0o600 });
  const stderr = createWriteStream(join(out, `${name}-child.stderr.raw.log`), { flags: 'wx', mode: 0o600 });
  const child = spawn(process.execPath, [join(here, 'child-shim.mjs')], {
    cwd: project, env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: project,
      OMEGA_BRIDGE_PROTOCOL: 'omega-bridge/1', OMEGA_BRIDGE_PORT: String(port),
      OMEGA_BRIDGE_TOKEN: token, OMEGA_BRIDGE_DATA: dataDir,
      MASTRA_PROOF_RUNTIME: runtime, MASTRA_PROOF_PROJECT: project,
      MASTRA_PROOF_DENIALS: process.env.MASTRA_PROOF_DENIALS,
      MASTRA_PROOF_OBSERVATIONS: observations, MASTRA_PROOF_CHILD_ID: name,
      MASTRA_TELEMETRY_DISABLED: 'true', MASTRA_OFFLINE: 'true',
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(stdout); child.stderr.pipe(stderr);
  let closed = false, spawnError = false;
  child.on('error', () => { spawnError = true; });
  const exited = new Promise(resolve => child.once('close', code => {
    closed = true; record.children.push({ name, closed: true, exitCode: code }); resolve();
  }));
  let closing;
  const close = () => closing ??= (async () => {
    if (!closed) {
      child.kill('SIGTERM'); await Promise.race([exited, delay(500)]);
      if (!closed) child.kill('SIGKILL');
      await bounded(exited, 4000, 'Child cleanup timeout');
    }
    await Promise.all([stdout, stderr].map(stream => stream.writableFinished ? Promise.resolve() :
      new Promise((resolve, reject) => { stream.once('finish', resolve); stream.once('error', reject); })));
  })();
  t.after(close);
  const http = (route, { auth = true, body, method = 'GET', timeout = 20000 } = {}) =>
    fetch(`http://127.0.0.1:${port}${api}${route}`, {
      method, headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeout),
    });
  const startAt = performance.now();
  for (;;) {
    if (closed || spawnError || performance.now() - startAt > 20000) {
      const error = new Error('SETUP_ERROR: child readiness unavailable; classify separate raw logs');
      error.code = 'SETUP_ERROR'; throw error;
    }
    try {
      const response = await http('/health', { timeout: 500 });
      if (response.status === 200 && (await response.json()).ready === true) break;
    } catch { /* Readiness retry only; raw child output remains retained separately. */ }
    await delay(30);
  }
  return { http, close, observations, readyMilliseconds: performance.now() - startAt };
}
async function describe(child) {
  assert.equal((await child.http('/health', { auth: false })).status, 401);
  assert.equal((await child.http('/describe', { auth: false })).status, 401);
  const health = await child.http('/health'); assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ready: true });
  const response = await child.http('/describe'); assert.equal(response.status, 200);
  const catalog = await response.json();
  assert.equal(catalog.protocol, 'omega-bridge/1');
  assert.equal(catalog.entries.length, 1);
  const entry = catalog.entries[0];
  assert.equal(entry.id, 'src.mastra.agents.weather-agent.weatherAgent');
  assert.ok(!entry.loadError, 'Native discovery must not silently degrade');
  assert.equal(entry.state, 'replay'); assert.equal(entry.interrupts, false);
  assert.deepEqual(entry.requiredEnv, []);
  assert.deepEqual([...entry.streams].sort(), ['message', 'update']);
  return entry.id;
}
function request(entryId, runId, input, history = [], overrides = {}) {
  return { runId, entryId, threadId: 'replay-thread', input, previous: null, history,
    resume: null, traceparent: '', contentLane: true, ...overrides };
}
async function run(child, body) {
  const response = await child.http('/runs', { method: 'POST', body });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = response.body.getReader(), decoder = new TextDecoder(), frames = [];
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        if (!block.trim() || block.split('\n').every(line => line.startsWith(':'))) continue;
        const names = block.split('\n').filter(line => line.startsWith('event:'));
        assert.equal(names.length, 1);
        const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        frames.push({ kind: names[0].slice(6).trim(), ...JSON.parse(data) });
      }
      if (done) break;
    }
    assert.equal(buffer.trim(), '');
    assert.ok(frames.length > 0, 'Empty event output cannot pass');
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return frames;
}
function result(frames, contentLane = true) {
  const terminals = frames.filter(frame => ['final', 'error', 'interrupt'].includes(frame.kind));
  assert.equal(terminals.length, 1); assert.equal(terminals[0].kind, 'final');
  assert.equal(frames.at(-1), terminals[0]);
  assert.equal(terminals[0].output, expectedOutput);
  assert.ok(!Object.hasOwn(terminals[0], 'save'));
  const messages = frames.filter(frame => frame.kind === 'message');
  if (contentLane) {
    assert.ok(messages.length >= 2, 'Actual token deltas must stream');
    assert.equal(messages.map(frame => frame.text).join(''), expectedOutput, 'No duplicated final message');
  } else assert.equal(messages.length, 0);
  const updates = frames.filter(frame => frame.kind === 'update');
  assert.ok(updates.length > 0);
  for (const frame of updates) {
    assert.ok(frame.data && typeof frame.data === 'object' && !Array.isArray(frame.data));
    assert.ok(Object.keys(frame.data).every(key => ['type', 'event', 'toolName', 'toolCallId', 'id'].includes(key)));
    assert.ok(Object.values(frame.data).every(value => typeof value === 'string'));
  }
  assert.ok(updates.some(frame => Object.values(frame.data).includes('tool-call')));
  assert.ok(updates.some(frame => Object.values(frame.data).includes('tool-result')));
  assert.ok(!/PRIVATE_REASONING_SENTINEL|PRIVATE_LOCATION_SENTINEL|temperatureCelsius/.test(JSON.stringify(frames)));
  return terminals[0].output;
}
async function observations(child) {
  const lines = (await readFile(child.observations, 'utf8')).trim().split('\n');
  assert.ok(lines[0], 'Empty model observations cannot pass');
  return lines.map(line => JSON.parse(line));
}
function nativeCall(records, callId, expected) {
  const selected = records.filter(record => record.callId === callId);
  assert.equal(selected.length, 2, 'Expected native tool-request and genuine tool-result model calls');
  assert.equal(selected[0].genuineToolResult, false);
  assert.equal(selected[1].genuineToolResult, true);
  for (const record of selected) for (const [key, value] of Object.entries(expected)) assert.equal(record[key], value, key);
}
async function proof(t, id, body) {
  const record = { schema: 'mastra-direct-node/1', id, status: 'NOT_RUN', children: [],
    evidence: 'real Node child / actual SDK / simulated provider text / official fixed-weather tool',
    scope: 'caller-mediated replay, not native persistence; process-local guard, not OS sandbox', checks: {} };
  try {
    record.sourceBefore = await sourceCheck();
    const { loadAdapters } = await import(pathToFileURL(join(runtime, 'src/registry.mjs')).href);
    if (!(await loadAdapters()).some(adapter => adapter.IMPORT_ROOTS.includes('@mastra/core'))) {
      record.reason = 'FEATURE_ABSENT'; t.skip('No Mastra adapter; explicit unit feature assertion supplies RED'); return;
    }
    record.status = 'RUNNING';
    await body(record);
    record.sourceAfter = await sourceCheck();
    record.status = 'PASSED';
  } catch (error) {
    record.status = error.code === 'SETUP_ERROR' || record.status === 'NOT_RUN' ? 'SETUP_ERROR' : 'FAILED';
    record.reason = record.status === 'SETUP_ERROR' ? 'SETUP_OR_READINESS_UNAVAILABLE' : 'ASSERTION_OR_RUNTIME_FAILURE';
    throw error;
  } finally {
    await writeFile(join(out, `${id}.json`), JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
}

test('mastra C1 real discovery child authenticated health and describe', { timeout: 35000 }, async t => proof(t, 'C1', async record => {
  const child = await start(t, 'c1', join(out, 'c1-data'), record);
  try {
    await describe(child);
    record.checks.authenticatedHealthAndDescribe = true;
    record.checks.oneNativeEntryNoLoadError = true;
    record.timeToC1Milliseconds = child.readyMilliseconds;
  } finally { await child.close(); }
}));
test('mastra C2 caller replay two turns restart same dataDir and fresh control', { timeout: 90000 }, async t => proof(t, 'C2', async record => {
  const data = join(out, 'c2-data');
  const child = await start(t, 'c2-first', data, record);
  let first, firstOutput, second, secondOutput;
  try {
    const entryId = await describe(child);
    first = request(entryId, 'first', 'FIRST_TURN_MARKER');
    firstOutput = result(await run(child, first));
    second = request(entryId, 'second', 'SECOND_TURN_MARKER', [
      { role: 'user', content: first.input }, { role: 'assistant', content: firstOutput },
    ]);
    const before = JSON.stringify(second);
    secondOutput = result(await run(child, second));
    assert.equal(JSON.stringify(second), before);
    const seen = await observations(child);
    nativeCall(seen, 1, { firstInput: true, firstOutput: false, secondInput: false, assistantOutput: false });
    nativeCall(seen, 2, { firstInput: true, firstOutput: true, secondInput: true, assistantOutput: true });
    record.checks.twoTurnsNativePrompt = true;
  } finally { await child.close(); }
  const restarted = await start(t, 'c2-restart', data, record);
  try {
    const entryId = await describe(restarted);
    const restored = [...second.history, { role: 'user', content: second.input }, { role: 'assistant', content: secondOutput }];
    result(await run(restarted, request(entryId, 'restart', 'RESTART_TURN_MARKER', restored)));
    result(await run(restarted, request(entryId, 'fresh', 'FRESH_TURN_MARKER', [], { threadId: 'fresh-thread' })));
    const seen = await observations(restarted);
    nativeCall(seen, 1, { firstInput: true, firstOutput: true, secondInput: true, restartInput: true, assistantOutput: true });
    nativeCall(seen, 2, { firstInput: false, firstOutput: false, secondInput: false, restartInput: false, freshInput: true, assistantOutput: false });
    record.checks.restartSameDataCallerRestoredHistory = true;
    record.checks.freshThreadIsolation = true;
    record.completedTurns = 4;
  } finally { await restarted.close(); }
}));
test('mastra C3 native token tool updates final filtering and idle controls', { timeout: 60000 }, async t => proof(t, 'C3', async record => {
  const child = await start(t, 'c3', join(out, 'c3-data'), record);
  try {
    const entryId = await describe(child);
    result(await run(child, request(entryId, 'stream', 'FIRST_TURN_MARKER')));
    result(await run(child, request(entryId, 'hidden', 'FRESH_TURN_MARKER', [], { contentLane: false })), false);
    const seen = await observations(child);
    nativeCall(seen, 1, { firstInput: true }); nativeCall(seen, 2, { freshInput: true });
    const cancelled = await child.http('/runs/stream/cancel', { method: 'POST' });
    assert.equal(cancelled.status, 404);
    assert.deepEqual(await cancelled.json(), { error: 'run_not_active' });
    const forgotten = await child.http('/threads/replay-thread', { method: 'DELETE' });
    assert.equal(forgotten.status, 200);
    assert.deepEqual(await forgotten.json(), { status: 'forgotten' });
    record.checks.nativeTokenToolRoundtripAndFinal = true;
    record.checks.noDuplicateMessageOrHiddenToolPayload = true;
    record.checks.completedRunCancelNotActive404 = true;
    record.checks.idleThreadForget200 = true;
    record.completedTurns = 2;
  } finally { await child.close(); }
}));
