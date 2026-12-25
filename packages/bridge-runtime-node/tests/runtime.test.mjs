import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  agentModule, api, deadline, digest, events, fixtureRoot, genericFailure, installation,
  project, put, request, requireRuntime, run, startRuntime, workspace,
} from './helpers.mjs';

async function description(runtime) {
  const response = await runtime.http(`${api}/describe`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.protocol, 'omega-bridge/1');
  assert.equal(typeof body.agent.language, 'string');
  assert.equal(typeof body.agent.version, 'string');
  assert.ok(Array.isArray(body.entries));
  return body;
}

async function explicitRuntime(t, { fixture = 'edge-cases.mjs', target = 'agent.mjs:invoke', source, env } = {}) {
  requireRuntime();
  const projectRoot = await workspace(t);
  await put(projectRoot, target.split(':')[0], source ?? await readFile(join(fixtureRoot, 'callables', fixture), 'utf8'));
  const runtime = await startRuntime(t, { projectRoot, target, env });
  runtime.entryId = (await description(runtime)).entries[0].id;
  return runtime;
}

async function adapterRuntime(t, { files = { 'agent.mjs': agentModule }, sources } = {}) {
  requireRuntime();
  const installed = await installation(t, sources);
  const projectRoot = await project(t, files);
  const runtime = await startRuntime(t, { root: installed.root, projectRoot });
  runtime.entryId = (await description(runtime)).entries[0]?.id;
  return runtime;
}

const bodyFor = (runtime, overrides = {}) => request({ entryId: runtime.entryId, ...overrides });
const lifecyclePath = (runtime, body) => join(runtime.dataRoot, 'adapters', digest(body.entryId),
  body.threadId === null ? 'runs' : 'threads', digest(body.threadId ?? body.runId), 'lifecycle.json');

for (const [method, route] of [
  ['GET', `${api}/health`], ['GET', `${api}/describe`], ['POST', `${api}/runs`],
  ['POST', `${api}/runs/run-one/cancel`], ['DELETE', `${api}/threads/thread-one`], ['GET', '/unknown'],
]) {
  test(`authentication precedes routing or invocation: ${method} ${route}`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await explicitRuntime(t);
    for (const auth of [null, 'wrong-synthetic-bearer']) {
      const response = await runtime.http(route, { method, auth, ...(method === 'POST' ? { raw: '{invalid' } : {}) });
      assert.equal(response.status, 401);
      await response.text();
    }
    assert.ok(!existsSync(join(runtime.projectRoot, 'invocations.txt')));
  });
}

test('authenticated unknown routes return 404', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await explicitRuntime(t);
  for (const method of ['GET', 'POST', 'DELETE']) {
    const response = await runtime.http('/unknown', { method });
    assert.equal(response.status, 404);
    await response.text();
  }
  assert.ok(!existsSync(join(runtime.projectRoot, 'invocations.txt')));
});

test('inactive cancel and missing forget report real absence without invoking the callable', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await explicitRuntime(t);
  for (const [method, route, status, expected] of [
    ['POST', `${api}/runs/run-one/cancel`, 404, { error: 'run_not_active' }],
    ['DELETE', `${api}/threads/thread-one`, 200, { status: 'forgotten' }],
  ]) {
    const response = await runtime.http(route, { method });
    assert.equal(response.status, status);
    const text = await response.text();
    assert.doesNotMatch(text, /"kind"\s*:\s*"(?:final|cancelled)"/);
    assert.deepEqual(JSON.parse(text), expected);
  }
  assert.ok(!existsSync(join(runtime.projectRoot, 'invocations.txt')));
});

for (const fixture of ['sync.mjs', 'async.mjs']) {
  test(`explicit ${fixture} receives the unchanged full body and kind objects stay ordinary output`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await explicitRuntime(t, { fixture });
    const described = (await description(runtime)).entries;
    assert.equal(described.length, 1);
    assert.equal(described[0].state, 'replay');
    assert.ok(!described[0].loadError);
    const body = bodyFor(runtime, { previous: { checkpoint: 1 }, history: [{ role: 'assistant', content: [1, null] }], contentLane: false });
    const frames = await run(runtime, body);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].kind, 'final');
    assert.equal(frames[0].payload.output.kind, 'message');
    assert.deepEqual(frames[0].payload.output.originalRequest, body);
    assert.ok(!Object.hasOwn(frames[0].payload.output.originalRequest, 'dataDir'));
  });
}

test('explicit CommonJS callable is supported without static require discovery', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await explicitRuntime(t, { target: 'agent.cjs:invoke', source: 'exports.invoke = body => body;' });
  const body = bodyFor(runtime);
  assert.deepEqual(await run(runtime, body), [{ kind: 'final', payload: { output: body } }]);
});

for (const mode of ['undefined', 'nan', 'infinity', 'bigint', 'cycle', 'function', 'class', 'throw', 'reject']) {
  test(`explicit callable neutralizes execution or JSON failure: ${mode}`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await explicitRuntime(t);
    genericFailure(await run(runtime, bodyFor(runtime, { input: { mode } })), 'callable_failed');
  });
}

for (const [name, source, target] of [
  ['import-throws', "throw new Error('fixture-private-detail');", 'agent.mjs:invoke'],
  ['export-missing', 'export const other = () => null;', 'agent.mjs:invoke'],
  ['export-not-callable', 'export const invoke = 7;', 'agent.mjs:invoke'],
]) {
  test(`health is ready while explicit describe reports ${name}`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await explicitRuntime(t, { source, target });
    const health = await runtime.http(`${api}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ready: true });
    const catalog = await description(runtime);
    assert.equal(catalog.entries.length, 1);
    assert.equal(catalog.entries[0].loadError.code, 'module_failed');
    assert.doesNotMatch(JSON.stringify(catalog), /fixture-private-detail/);
    genericFailure(await run(runtime, bodyFor(runtime)), 'module_failed');
  });
}

test('control and reserved environment names are stripped before import and invocation', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await explicitRuntime(t, { env: {
    FI_SYNTHETIC: 'synthetic-only', fi_synthetic: 'synthetic-only',
    OMEGA_SYNTHETIC: 'synthetic-only', PYTHON_SYNTHETIC: 'synthetic-only',
  } });
  const frames = await run(runtime, bodyFor(runtime, { input: { mode: 'env-names' } }));
  assert.deepEqual(frames, [{ kind: 'final', payload: { output: { atImport: [], atRun: [] } } }]);
});

test('project import mutations cannot replace captured bridge controls', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await explicitRuntime(t, { source: `
    process.env.OMEGA_BRIDGE_PORT = '1';
    process.env.OMEGA_BRIDGE_TOKEN = 'changed-synthetic-control';
    process.env.OMEGA_BRIDGE_PROTOCOL = 'not-the-protocol';
    process.env.OMEGA_BRIDGE_DATA = '/unusable-synthetic-path';
    export const invoke = body => body;
  ` });
  const body = bodyFor(runtime);
  assert.deepEqual(await run(runtime, body), [{ kind: 'final', payload: { output: body } }]);
  const unauthorized = await runtime.http(`${api}/health`, { auth: 'changed-synthetic-control' });
  assert.equal(unauthorized.status, 401);
  await unauthorized.text();
});

for (const missing of ['runId', 'entryId', 'threadId', 'input', 'previous', 'history', 'resume', 'traceparent', 'contentLane']) {
  test(`run request requires ${missing}`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await explicitRuntime(t);
    const body = bodyFor(runtime);
    delete body[missing];
    const response = await runtime.http(`${api}/runs`, { method: 'POST', body });
    assert.equal(response.status, 400);
    await response.text();
    assert.ok(!existsSync(join(runtime.projectRoot, 'invocations.txt')));
  });
}

for (const [name, override] of [
  ['empty-run', { runId: '' }], ['numeric-run', { runId: 1 }], ['unknown-entry', { entryId: 'missing' }],
  ['invalid-thread', { threadId: 1 }], ['invalid-traceparent-type', { traceparent: null }],
  ['invalid-content-lane', { contentLane: 'true' }], ['nonarray-history', { history: {} }],
  ['system-history-role', { history: [{ role: 'system', content: 'not allowed' }] }],
  ['missing-history-content', { history: [{ role: 'user' }] }],
  ['null-history-turn', { history: [null] }], ['resume-without-interrupts', { resume: { answer: true } }],
]) {
  test(`run request rejects ${name} before execution`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await explicitRuntime(t);
    const response = await runtime.http(`${api}/runs`, { method: 'POST', body: bodyFor(runtime, override) });
    assert.equal(response.status, 400);
    await response.text();
    assert.ok(!existsSync(join(runtime.projectRoot, 'invocations.txt')));
  });
}

for (const raw of ['{invalid', 'null', '[]', '', '{"runId":1e400}']) {
  test(`run request rejects malformed or non-object JSON ${JSON.stringify(raw)}`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await explicitRuntime(t);
    const response = await runtime.http(`${api}/runs`, { method: 'POST', raw });
    assert.equal(response.status, 400);
    await response.text();
    assert.ok(!existsSync(join(runtime.projectRoot, 'invocations.txt')));
  });
}

test('run request rejects nonfinite JSON numbers in otherwise valid input', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await explicitRuntime(t);
  const raw = JSON.stringify(bodyFor(runtime, { input: 'NUMBER_SENTINEL' })).replace('"NUMBER_SENTINEL"', '1e400');
  const response = await runtime.http(`${api}/runs`, { method: 'POST', raw });
  assert.equal(response.status, 400);
  await response.text();
  assert.ok(!existsSync(join(runtime.projectRoot, 'invocations.txt')));
});

test('one MiB boundary accepts a complete valid body', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await explicitRuntime(t);
  const body = bodyFor(runtime, { input: '' });
  body.input = 'a'.repeat(1048576 - Buffer.byteLength(JSON.stringify(body)));
  assert.equal(Buffer.byteLength(JSON.stringify(body)), 1048576);
  assert.deepEqual(await run(runtime, body), [{ kind: 'final', payload: { output: body } }]);
});

test('body limit measures UTF-8 bytes and rejects oversized input before invocation', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await explicitRuntime(t);
  const raw = JSON.stringify(bodyFor(runtime, { input: 'é'.repeat(530000) }));
  assert.ok(raw.length < 1048576 && Buffer.byteLength(raw) > 1048576);
  const response = await runtime.http(`${api}/runs`, { method: 'POST', raw });
  assert.ok([400, 413].includes(response.status));
  await response.text();
  assert.ok(!existsSync(join(runtime.projectRoot, 'invocations.txt')));
});

for (const mode of ['final', 'interrupt', 'error']) {
  test(`adapter ${mode} stops iteration and completes cleanup before terminal emission`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await adapterRuntime(t);
    const body = bodyFor(runtime, { input: { mode }, previous: { saved: 1 },
      history: [{ role: 'user', content: { replay: 2 } }], resume: { answer: 3 } });
    const frames = [];
    for await (const frame of events(await runtime.http(`${api}/runs`, { method: 'POST', body }))) {
      frames.push(frame);
      if (['final', 'interrupt', 'error'].includes(frame.kind)) {
        assert.deepEqual(JSON.parse(await readFile(lifecyclePath(runtime, body), 'utf8')), { closed: true, pulledAfterTerminal: false });
      }
    }
    assert.deepEqual(frames.map(frame => frame.kind), ['message', 'update', 'custom', mode]);
    assert.deepEqual(frames[0].payload, { text: 'chunk-one' });
    assert.deepEqual(frames[2].payload, { name: 'synthetic', data: [null, true, 3] });
    const state = frames[1].payload.data.state;
    const { input, ...wireState } = body;
    assert.deepEqual(state, { ...wireState, dataDir: join(runtime.dataRoot, 'adapters', digest(body.entryId), 'threads', digest(body.threadId)) });
    assert.deepEqual(frames[1].payload.data.input, body.input);
    assert.ok(!JSON.stringify(frames).includes('must-not-be-pulled'));
    if (mode === 'final') assert.deepEqual(frames.at(-1).payload.save, { saved: true });
  });
}

test('completed adapter cancel leaves state unchanged and forget removes only its private thread', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await adapterRuntime(t);
  const body = bodyFor(runtime);
  await run(runtime, body);
  const before = await readFile(lifecyclePath(runtime, body), 'utf8');
  // The old synthetic fixture uses the process umask; F1 requires private subtree files.
  await chmod(lifecyclePath(runtime, body), 0o600);
  const neighbor = bodyFor(runtime, { runId: 'neighbor-run', threadId: 'neighbor-thread' });
  const threadless = bodyFor(runtime, { runId: 'threadless-run', threadId: null });
  await run(runtime, neighbor);
  await run(runtime, threadless);
  const neighborBefore = await readFile(lifecyclePath(runtime, neighbor), 'utf8');
  const runBefore = await readFile(lifecyclePath(runtime, threadless), 'utf8');
  const cancellation = await runtime.http(`${api}/runs/run-one/cancel`, { method: 'POST' });
  assert.equal(cancellation.status, 404);
  assert.deepEqual(await cancellation.json(), { error: 'run_not_active' });
  assert.equal(await readFile(lifecyclePath(runtime, body), 'utf8'), before);
  const forgotten = await runtime.http(`${api}/threads/thread-one`, { method: 'DELETE' });
  assert.equal(forgotten.status, 200);
  assert.deepEqual(await forgotten.json(), { status: 'forgotten' });
  assert.ok(!existsSync(dirname(lifecyclePath(runtime, body))));
  assert.equal(await readFile(lifecyclePath(runtime, neighbor), 'utf8'), neighborBefore);
  assert.equal(await readFile(lifecyclePath(runtime, threadless), 'utf8'), runBefore);
});

test('contentLane false suppresses only message frames', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await adapterRuntime(t);
  const frames = await run(runtime, bodyFor(runtime, { contentLane: false }));
  assert.deepEqual(frames.map(frame => frame.kind), ['update', 'custom', 'final']);
  assert.equal(frames[0].payload.data.state.contentLane, false);
});

test('adapter SSE is incremental before the generator is released', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await adapterRuntime(t);
  const releasePath = join(runtime.projectRoot, 'release-stream');
  const body = bodyFor(runtime, { input: { mode: 'gated', releasePath } });
  const response = await deadline(runtime.http(`${api}/runs`, { method: 'POST', body }), 2000, 'SSE headers were buffered');
  const stream = events(response);
  try {
    const first = await deadline(stream.next(), 1500, 'First message was buffered until completion');
    assert.deepEqual(first.value, { kind: 'message', payload: { text: 'chunk-one' } });
    assert.ok(!existsSync(releasePath));
    await writeFile(releasePath, 'release', { flag: 'wx' });
    const rest = [];
    for await (const frame of stream) rest.push(frame.kind);
    assert.deepEqual(rest, ['update', 'custom', 'final']);
  } finally {
    // Release an outstanding next() even if the incrementality assertion failed.
    if (!existsSync(releasePath)) await writeFile(releasePath, 'release', { flag: 'wx' });
    await stream.return();
  }
});

for (const mode of ['invalid', 'nonfinite', 'missing', 'throw', 'cleanup-throw']) {
  test(`adapter failure emits one neutral terminal and closes its iterator: ${mode}`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await adapterRuntime(t);
    const body = bodyFor(runtime, { input: { mode } });
    const frames = await run(runtime, body);
    genericFailure(frames);
    const expected = mode === 'missing' ? ['update', 'error']
      : mode === 'cleanup-throw' ? ['message', 'update', 'custom', 'error'] : ['error'];
    assert.deepEqual(frames.map(frame => frame.kind), expected);
    assert.deepEqual(JSON.parse(await readFile(lifecyclePath(runtime, body), 'utf8')), { closed: true, pulledAfterTerminal: false });
  });
}

for (const mode of ['mutate-bigint', 'mutate-infinity']) {
  test(`terminal output is snapshotted before cleanup mutates it: ${mode}`, { timeout: 20000 }, async t => {
    requireRuntime();
    const runtime = await adapterRuntime(t);
    let frames;
    try { frames = await run(runtime, bodyFor(runtime, { input: { mode } })); }
    catch { frames = []; }
    assert.deepEqual(frames, [{ kind: 'final', payload: { output: { value: 'before' } } }],
      'Cleanup must not drop or corrupt a validated terminal output');
  });
}

test('a generator suspended in yielding cleanup cannot report successful completion', { timeout: 20000 }, async t => {
  requireRuntime();
  const runtime = await adapterRuntime(t);
  const body = bodyFor(runtime, { input: { mode: 'cleanup-yield' } });
  const frames = await run(runtime, body);
  genericFailure(frames);
  assert.deepEqual(frames.map(frame => frame.kind), ['message', 'update', 'custom', 'error']);
  assert.ok(!existsSync(lifecyclePath(runtime, body)), 'Incomplete cleanup must not be represented as completed');
});

for (const [name, replacement] of [
  ['promise-of-iterator', 'export async function run(...args) { return validRun(...args); }'],
  ['sync-iterator', "export function* run() { yield { kind: 'final', output: null }; }"],
  ['bare-output', 'export function run() { return { output: null }; }'],
]) {
  test(`adapter run rejects ${name} instead of treating it as a valid async stream`, { timeout: 20000 }, async t => {
    requireRuntime();
    const source = (await readFile(join(fixtureRoot, 'registry-contract/adapter.mjs'), 'utf8'))
      .replace('export async function* run(', 'async function* validRun(') + '\n' + replacement;
    const runtime = await adapterRuntime(t, { sources: [source] });
    const catalog = await description(runtime);
    if (catalog.entries[0].loadError) {
      assert.equal(catalog.entries[0].id, 'discovery-error');
      genericFailure(await run(runtime, bodyFor(runtime)), 'discovery_failed');
    } else genericFailure(await run(runtime, bodyFor(runtime)));
  });
}

for (const failure of ['module-import', 'find-throws', 'invalid-metadata', 'duplicate-adapter']) {
  test(`health stays ready but a failed catalog is wholly non-runnable: ${failure}`, { timeout: 20000 }, async t => {
    requireRuntime();
    const source = await readFile(join(fixtureRoot, 'registry-contract/adapter.mjs'), 'utf8');
    let sources = [source];
    let files = { 'a-good.mjs': agentModule, 'z-bad.mjs': agentModule };
    if (failure === 'module-import') files['z-bad.mjs'] += "throw new Error('fixture-private-detail');";
    if (failure === 'find-throws') sources = [source.replace('export async function find(module) {',
      "export async function find(module) { if (module.__name__ === 'z-bad') throw new Error('fixture-private-detail');")];
    if (failure === 'invalid-metadata') sources = [source.replace("export const ADAPTER_ID = 'synthetic-native';", "export const ADAPTER_ID = '';")];
    if (failure === 'duplicate-adapter') sources = [source, source];
    const runtime = await adapterRuntime(t, { files, sources });
    const health = await runtime.http(`${api}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ready: true });
    const catalog = await description(runtime);
    assert.equal(catalog.entries.length, 1);
    assert.equal(catalog.entries[0].id, 'discovery-error');
    assert.equal(catalog.entries[0].loadError.code, 'discovery_failed');
    // The kind of the error, its file and its line, and nothing of its text.
    if (failure === 'module-import') assert.match(catalog.entries[0].loadError.message, /^Error \(z-bad\.mjs:\d+\)$/);
    assert.doesNotMatch(JSON.stringify(catalog), /fixture-private-detail/);
    genericFailure(await run(runtime, bodyFor(runtime)), 'discovery_failed');
    const partial = await runtime.http(`${api}/runs`, { method: 'POST', body: request({ entryId: 'a-good.agent' }) });
    assert.equal(partial.status, 400);
    await partial.text();
  });
}
