import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { api, deadline, digest, events, genericFailure, request, requireRegistry, run, syntheticToken } from './helpers.mjs';
import { accepted, adapterRuntime, bodyFor, callableRuntime, calls, cancel, collect, expectReply, forget,
  live, plan, released, seed, source, threadDir, waitFor, waitForCalls } from '../fixtures/controls/harness.mjs';
import { oldPeer } from '../fixtures/controls/old-peer.mjs';

const options = { timeout: 20000 };
const cancelled = frames => assert.deepEqual(frames, [{ kind: 'cancelled', payload: {} }]);
const busy = promise => expectReply(promise, 409, { error: 'thread_busy' });
const inactive = (runtime, id) => expectReply(cancel(runtime, id), 404, { error: 'run_not_active' });

test('controls new callable control leaves accepted extra request fields untouched', options, async t => {
  const runtime = await callableRuntime(t);
  const body = bodyFor(runtime, { extra: { original: true } });
  assert.deepEqual(await run(runtime, body), [{ kind: 'final', payload: { output: body } }]);
  assert.ok(existsSync(body.input.closed));
});

test('controls a custom PromiseLike forget resolving undefined is valid', options, async t => {
  const runtime = await adapterRuntime(t, { suffix: '\nexport function forget() { return { then(resolve) { resolve(undefined); } }; }' });
  const directory = await seed(runtime);
  await expectReply(forget(runtime, 'thread-one'), 200, { status: 'forgotten' });
  assert.ok(!existsSync(directory));
});

test('controls same-thread fences span entries while null-thread runs remain distinct', options, async t => {
  const runtime = await adapterRuntime(t, { files: {
    'a.mjs': "import '@bridge-fixture/native'; export const agent = { name: 'a' };",
    'z.mjs': "import '@bridge-fixture/native'; export const agent = { name: 'z' };",
  } });
  const body = bodyFor(runtime, { entryId: 'a.agent', input: { mode: 'wait' } });
  const { stream } = await live(runtime, body);
  await busy(forget(runtime, body.threadId));
  const nullThread = bodyFor(runtime, { entryId: 'z.agent', runId: 'null-thread', threadId: null });
  assert.equal((await run(runtime, nullThread)).at(-1).kind, 'final');
  await accepted(runtime, body.runId);
  cancelled(await collect(stream));
  await expectReply(forget(runtime, body.threadId), 200, { status: 'forgotten' });
});

test('controls RunControl stays frozen and outside unchanged JSON ThreadState', options, async t => {
  const runtime = await adapterRuntime(t);
  const body = bodyFor(runtime, { extra: { preserved: true }, previous: { saved: 1 }, history: [{ role: 'user', content: 'history' }], resume: { answer: 2 } });
  const frames = await run(runtime, body);
  const state = frames[0].payload.data.state;
  const expected = Object.fromEntries(['runId', 'entryId', 'threadId', 'previous', 'history', 'resume', 'traceparent', 'contentLane'].map(key => [key, body[key]]));
  assert.deepEqual(state, { ...expected, dataDir: threadDir(runtime, body.entryId, body.threadId) });
  assert.equal(frames[0].payload.data.frozen, true);
  assert.deepEqual(frames.at(-1).payload.output.input, body.input);
  assert.ok(!JSON.stringify(state).includes('signal'));
});

test('controls old three-argument adapter ignores the additive argument', options, async t => {
  const runtime = await adapterRuntime(t, { transform: text => text.replace('export async function* run(', 'async function* unusedRun('),
    suffix: '\nexport async function* run(agent, input, state) { yield { kind: "final", output: { input, state, arity: run.length } }; }' });
  const body = bodyFor(runtime);
  const frames = await run(runtime, body);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].payload.output.arity, 3);
  assert.deepEqual(frames[0].payload.output.input, body.input);
  assert.deepEqual(Object.keys(frames[0].payload.output.state).sort(), ['contentLane', 'dataDir', 'entryId', 'history', 'previous', 'resume', 'runId', 'threadId', 'traceparent'].sort());
});

test('controls old one-argument callable receives the full original request', options, async t => {
  const runtime = await callableRuntime(t, 'export function invoke(body) { return { body, arity: invoke.length }; }');
  const body = bodyFor(runtime, { extra: { preserved: ['extra'] } });
  assert.deepEqual(await run(runtime, body), [{ kind: 'final', payload: { output: { body, arity: 1 } } }]);
});

test('controls fake old peer still reports 501 without successful absence', options, async t => {
  const url = await oldPeer(t);
  for (const [method, route] of [['POST', '/omega-bridge/v1/runs/old/cancel'], ['DELETE', '/omega-bridge/v1/threads/old']]) {
    const unauthorized = await fetch(url + route, { method });
    assert.equal(unauthorized.status, 401);
    await unauthorized.text();
    const response = await fetch(url + route, { method, headers: { Authorization: 'Bearer synthetic-old-peer' } });
    assert.equal(response.status, 501);
    assert.deepEqual(await response.json(), { error: 'Unsupported' });
  }
});

test('controls adapters cannot yield the runtime-owned cancelled frame', async () => {
  const { validateFrame } = await requireRegistry();
  assert.throws(() => validateFrame({ kind: 'cancelled' }));
  assert.throws(() => genericFailure([{ kind: 'error', payload: { message: 'Safe', code: 'adapter_failed' } }, { kind: 'cancelled', payload: {} }]));
});

test('controls synchronous reservation rejects duplicates and invalid bodies cannot disturb a run', options, async t => {
  const runtime = await adapterRuntime(t);
  const release = join(runtime.projectRoot, 'release');
  const body = bodyFor(runtime, { input: { release } });
  const { stream } = await live(runtime, body);
  try {
    const invalid = { ...body };
    delete invalid.history;
    const invalidResponse = await runtime.http(`${api}/runs`, { method: 'POST', body: invalid });
    assert.equal(invalidResponse.status, 400);
    await invalidResponse.text();
    await expectReply(runtime.http(`${api}/runs`, { method: 'POST', body }), 409, { error: 'run_active' });
    const sibling = bodyFor(runtime, { runId: 'sibling', threadId: 'sibling-thread' });
    assert.equal((await run(runtime, sibling)).at(-1).kind, 'final');
    await accepted(runtime, body.runId);
    await released(release);
    cancelled(await collect(stream));
    await inactive(runtime, body.runId);
  } finally { await released(release); }
});

test('controls cancellation retains uncooperative work and closing reservations with one abort', options, async t => {
  const runtime = await adapterRuntime(t);
  const release = join(runtime.projectRoot, 'release');
  const cleanupRelease = join(runtime.projectRoot, 'cleanup-release');
  const body = bodyFor(runtime, { input: { release, cleanupRelease } });
  const { stream } = await live(runtime, body);
  try {
    await accepted(runtime, body.runId);
    await accepted(runtime, body.runId);
    await delay(50);
    assert.ok(!existsSync(body.input.closing), 'Pending next() must settle before return()');
    assert.ok(!existsSync(body.input.closed));
    await expectReply(runtime.http(`${api}/runs`, { method: 'POST', body }), 409, { error: 'run_active' });
    await busy(forget(runtime, body.threadId));
    await released(release);
    await waitFor(body.input.closing);
    await accepted(runtime, body.runId);
    await busy(forget(runtime, body.threadId));
    assert.equal(await readFile(body.input.aborts, 'utf8'), '1');
    await released(cleanupRelease);
    cancelled(await collect(stream));
    assert.ok(existsSync(body.input.closed));
    assert.ok(!existsSync(body.input.trailing));
    await inactive(runtime, body.runId);
  } finally { await released(release, cleanupRelease); }
});

test('controls normal terminal wins before cleanup and keeps its snapshot', options, async t => {
  const runtime = await adapterRuntime(t);
  const cleanupRelease = join(runtime.projectRoot, 'cleanup-release');
  const body = bodyFor(runtime, { input: { mode: 'snapshot', cleanupRelease } });
  const { stream } = await live(runtime, body);
  try {
    await waitFor(body.input.closing);
    await expectReply(cancel(runtime, body.runId), 409, { error: 'run_finishing' });
    await busy(forget(runtime, body.threadId));
    await released(cleanupRelease);
    assert.deepEqual(await collect(stream), [{ kind: 'final', payload: { output: { value: 'before' }, save: { committed: true } } }]);
    assert.ok(existsSync(body.input.closed));
    assert.ok(!existsSync(body.input.aborts));
    assert.ok(!existsSync(body.input.trailing));
    await inactive(runtime, body.runId);
  } finally { await released(cleanupRelease); }
});

for (const mode of ['reason', 'cause', 'name-only', 'other-fault', 'invalid', 'error', 'missing', 'final', 'interrupt', 'content']) {
  test(`controls post-cancel settlement preserves the right terminal: ${mode}`, options, async t => {
    const runtime = await adapterRuntime(t);
    const release = join(runtime.projectRoot, 'release');
    const body = bodyFor(runtime, { input: { mode, release } });
    const { stream } = await live(runtime, body);
    try {
      await accepted(runtime, body.runId);
      await released(release);
      const frames = await collect(stream);
      if (['name-only', 'other-fault', 'invalid'].includes(mode)) genericFailure(frames);
      else if (mode === 'error') assert.deepEqual(frames, [{ kind: 'error', payload: { message: 'Synthetic error', code: 'synthetic' } }]);
      else cancelled(frames);
      assert.ok(existsSync(body.input.closed));
      assert.ok(!existsSync(body.input.trailing));
    } finally { await released(release); }
  });
}

for (const cleanup of ['throw', 'yield', 'missing-return']) {
  test(`controls incomplete cancellation cleanup is an error: ${cleanup}`, options, async t => {
    const runtime = await adapterRuntime(t, cleanup === 'missing-return' ? {
      transform: text => text.replace('export async function* run(', 'async function* originalRun('),
      suffix: '\nexport function run(...args) { const inner = originalRun(...args); return { next: inner.next.bind(inner), [Symbol.asyncIterator]() { return this; } }; }',
    } : {});
    const release = join(runtime.projectRoot, 'release');
    const body = bodyFor(runtime, { input: { cleanup, release } });
    const { stream } = await live(runtime, body);
    try {
      await accepted(runtime, body.runId);
      await released(release);
      genericFailure(await collect(stream));
      assert.equal(existsSync(body.input.closed), cleanup === 'throw');
    } finally { await released(release); }
  });
}

test('controls disconnect requests one abort but does not retire pending work', options, async t => {
  const runtime = await adapterRuntime(t);
  const release = join(runtime.projectRoot, 'release');
  const body = bodyFor(runtime, { input: { release } });
  const response = await runtime.http(`${api}/runs`, { method: 'POST', body });
  await waitFor(body.input.started);
  await response.body.cancel();
  try {
    await waitFor(body.input.aborts);
    await accepted(runtime, body.runId);
    assert.equal(await readFile(body.input.aborts, 'utf8'), '1');
    await busy(forget(runtime, body.threadId));
    assert.ok(!existsSync(body.input.closed));
    await released(release);
    await waitFor(body.input.closed);
    await inactive(runtime, body.runId);
  } finally { await released(release); }
});

test('controls backpressure wakes on abort and terminal delivery uses transport liveness', options, async t => {
  const runtime = await adapterRuntime(t);
  // The helper's fetch wrapper deliberately hides its port; the redirect-free health response exposes its URL.
  const health = await runtime.http(`${api}/health`);
  await health.text();
  const target = new URL(`${api}/runs`, health.url);
  const body = bodyFor(runtime, { input: { mode: 'flood' } });
  const response = await new Promise((resolve, reject) => {
    const outgoing = httpRequest(target, { method: 'POST', headers: { Authorization: `Bearer ${syntheticToken}`, 'content-type': 'application/json' } }, incoming => {
      incoming.pause();
      resolve(incoming);
    });
    outgoing.on('error', reject);
    outgoing.end(JSON.stringify(body));
  });
  try {
    await waitFor(body.input.started);
    await delay(100);
    await accepted(runtime, body.runId);
    await waitFor(body.input.closed);
    const text = await deadline(new Promise((resolve, reject) => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks).toString()));
      response.on('error', reject);
      response.resume();
    }), 5000, 'Cancelled terminal was blocked by the aborted work signal');
    const kinds = [...text.matchAll(/^event: (.+)$/gm)].map(match => match[1]);
    assert.equal(kinds.at(-1), 'cancelled');
    assert.equal(kinds.filter(kind => ['cancelled', 'error', 'final', 'interrupt'].includes(kind)).length, 1);
    assert.ok(text.endsWith('event: cancelled\ndata: {}\n\n'));
  } finally { response.destroy(); }
});

for (const route of ['cancel', 'forget']) {
  test(`controls malformed identifiers are rejected rather than treated as absence: ${route}`, options, async t => {
    const runtime = await callableRuntime(t);
    for (const encoded of ['%', '%C0%AF', '%ED%A0%80']) {
      const response = await runtime.http(route === 'cancel' ? `${api}/runs/${encoded}/cancel` : `${api}/threads/${encoded}`, { method: route === 'cancel' ? 'POST' : 'DELETE' });
      assert.equal(response.status, 400);
      await response.text();
    }
  });
}

for (const id of ['', 'literal%2F', '../路径/with space']) {
  test(`controls forget decodes once and addresses hashed thread ${JSON.stringify(id)}`, options, async t => {
    const runtime = await adapterRuntime(t, { hook: true });
    const directory = await seed(runtime, id);
    const neighbor = await seed(runtime, 'neighbor');
    await expectReply(forget(runtime, id), 200, { status: 'forgotten' });
    assert.ok(!existsSync(directory));
    assert.ok(existsSync(join(neighbor, 'state')));
    assert.equal((await calls(runtime))[0].threadId, id);
    assert.equal((await calls(runtime))[0].dataDir, directory);
  });
}

test('controls encoded run IDs decode exactly once and abort reasons are per-run', options, async t => {
  const runtime = await adapterRuntime(t, {
    transform: text => text.replace('const signal = control.signal;', `const signal = control.signal;
      signal.addEventListener('abort', () => {
        if (globalThis.previousReason === signal.reason) throw new Error('reused cancellation reason');
        globalThis.previousReason = signal.reason;
      });`),
  });
  for (const id of ['run%2F', 'run/路径']) {
    const body = bodyFor(runtime, { runId: id, input: { mode: 'wait' } });
    const { stream } = await live(runtime, body);
    await accepted(runtime, id);
    cancelled(await collect(stream));
    await inactive(runtime, id);
  }
});

for (const hook of [false, true]) {
  for (const existing of [false, true]) {
    test(`controls forget default and optional hook: hook=${hook} existing=${existing}`, options, async t => {
      const runtime = await adapterRuntime(t, { hook });
      const directory = threadDir(runtime, runtime.entryId, 'thread-one');
      if (existing) await seed(runtime);
      const runDirectory = join(runtime.dataRoot, 'adapters', digest(runtime.entryId), 'runs', digest('run-neighbor'));
      await mkdir(runDirectory, { recursive: true, mode: 0o700 });
      await writeFile(join(runDirectory, 'state'), 'run-state', { mode: 0o600 });
      const sibling = await seed(runtime, 'neighbor');
      await expectReply(forget(runtime, 'thread-one'), 200, { status: 'forgotten' });
      await expectReply(forget(runtime, 'thread-one'), 200, { status: 'forgotten' });
      assert.ok(!existsSync(directory));
      assert.equal(await readFile(join(sibling, 'state'), 'utf8'), 'synthetic-state');
      assert.equal(await readFile(join(runDirectory, 'state'), 'utf8'), 'run-state');
      assert.ok(existsSync(dirname(directory)));
      if (hook) assert.deepEqual((await calls(runtime)).map(call => call.existed), [existing, false]);
      else assert.deepEqual(await calls(runtime), []);
    });
  }
}

test('controls missing forget does not create a namespace and hooks may create then remove one', options, async t => {
  const runtime = await adapterRuntime(t);
  await expectReply(forget(runtime, 'missing'), 200, { status: 'forgotten' });
  assert.ok(!existsSync(join(runtime.dataRoot, 'adapters')));
  const hooked = await adapterRuntime(t, { hook: true });
  await plan(hooked, { mutate: 'create' });
  await expectReply(forget(hooked, 'missing'), 200, { status: 'forgotten' });
  assert.equal((await calls(hooked))[0].existed, false);
  assert.ok(!existsSync(threadDir(hooked, hooked.entryId, 'missing')));
});

test('controls sorted multi-entry forget supports partial failure and idempotent retry', options, async t => {
  const runtime = await adapterRuntime(t, { hook: true, files: {
    'z.mjs': "import '@bridge-fixture/native'; export const agent = { name: 'z' };",
    'a.mjs': "import '@bridge-fixture/native'; export const agent = { name: 'a' };",
  } });
  const first = await seed(runtime, 'thread-one', 'a.agent');
  const second = await seed(runtime, 'thread-one', 'z.agent');
  await plan(runtime, { failName: 'z' });
  await expectReply(forget(runtime, 'thread-one'), 500, { error: 'thread_forget_failed' });
  assert.ok(!existsSync(first));
  assert.ok(existsSync(join(second, 'state')));
  assert.deepEqual((await calls(runtime)).map(call => call.name), ['a', 'z']);
  await plan(runtime, {});
  await expectReply(forget(runtime, 'thread-one'), 200, { status: 'forgotten' });
  assert.ok(!existsSync(second));
  assert.deepEqual((await calls(runtime)).map(call => [call.name, call.existed]), [['a', true], ['z', true], ['a', false], ['z', true]]);
});

for (const mode of ['throw', 'reject', 'nonthenable', 'nonvoid']) {
  test(`controls hook failure never triggers default removal: ${mode}`, options, async t => {
    const runtime = await adapterRuntime(t, { hook: true });
    const directory = await seed(runtime);
    await plan(runtime, { mode });
    await expectReply(forget(runtime, 'thread-one'), 500, { error: 'thread_forget_failed' });
    assert.equal(await readFile(join(directory, 'state'), 'utf8'), 'synthetic-state');
    await plan(runtime, {});
    await expectReply(forget(runtime, 'thread-one'), 200, { status: 'forgotten' });
  });
}

for (const value of ['undefined', 'null', '7', '{}']) {
  test(`controls present nonfunction forget invalidates the catalog: ${value}`, options, async t => {
    const runtime = await adapterRuntime(t, { suffix: `\nexport const forget = ${value};` });
    assert.equal(runtime.entries[0].loadError?.code, 'discovery_failed');
    await expectReply(forget(runtime, 'thread-one'), 503, { error: 'adapter_unavailable' });
  });
}

test('controls failed explicit catalog cannot report forgotten absence', options, async t => {
  const runtime = await callableRuntime(t, 'export const invoke = 7;');
  await expectReply(forget(runtime, 'missing'), 503, { error: 'adapter_unavailable' });
});

test('controls forget retains its fence after client timeout while unrelated threads progress', options, async t => {
  const runtime = await adapterRuntime(t, { hook: true });
  await seed(runtime);
  const release = join(runtime.projectRoot, 'forget-release');
  await plan(runtime, { release });
  const abort = new AbortController();
  const pending = forget(runtime, 'thread-one', { signal: abort.signal }).catch(error => error);
  try {
    await waitForCalls(runtime);
    abort.abort();
    await pending;
    await busy(forget(runtime, 'thread-one'));
    await busy(runtime.http(`${api}/runs`, { method: 'POST', body: bodyFor(runtime) }));
    const sibling = bodyFor(runtime, { runId: 'sibling', threadId: 'other-thread' });
    assert.equal((await run(runtime, sibling)).at(-1).kind, 'final');
    await released(release);
    const end = Date.now() + 3000;
    while (existsSync(threadDir(runtime, runtime.entryId, 'thread-one')) && Date.now() < end) await delay(10);
    assert.ok(!existsSync(threadDir(runtime, runtime.entryId, 'thread-one')));
    await expectReply(forget(runtime, 'thread-one'), 200, { status: 'forgotten' });
  } finally { abort.abort(); await released(release); }
});

for (const level of ['root', 'adapters', 'entry', 'threads', 'thread', 'subdirectory', 'file']) {
  test(`controls forget refuses nonprivate permissions before hooks: ${level}`, options, async t => {
    const runtime = await adapterRuntime(t, { hook: true });
    const directory = await seed(runtime);
    const paths = { root: runtime.dataRoot, adapters: join(runtime.dataRoot, 'adapters'), entry: dirname(dirname(directory)),
      threads: dirname(directory), thread: directory, subdirectory: join(directory, 'subdirectory'), file: join(directory, 'state') };
    await mkdir(paths.subdirectory, { mode: 0o700 });
    await chmod(paths[level], level === 'file' ? 0o644 : 0o755);
    await expectReply(forget(runtime, 'thread-one'), 409, { error: 'unsafe_thread_path' });
    assert.deepEqual(await calls(runtime), []);
    assert.ok(existsSync(join(directory, 'state')));
  });
}

for (const dangling of [false, true]) {
  for (const level of ['root', 'adapters', 'entry', 'threads', 'thread', 'subtree']) {
    test(`controls forget refuses every symlink before hooks: dangling=${dangling} level=${level}`, options, async t => {
      const runtime = await adapterRuntime(t, { hook: true });
      const directory = await seed(runtime);
      const paths = { root: runtime.dataRoot, adapters: join(runtime.dataRoot, 'adapters'), entry: dirname(dirname(directory)),
        threads: dirname(directory), thread: directory, subtree: join(directory, 'subtree') };
      const selected = paths[level];
      const backup = selected + '-preserved';
      if (level === 'subtree') await mkdir(selected, { mode: 0o700 });
      await rename(selected, backup);
      await symlink(dangling ? selected + '-missing' : backup, selected);
      await expectReply(forget(runtime, 'thread-one'), 409, { error: 'unsafe_thread_path' });
      assert.deepEqual(await calls(runtime), []);
      assert.ok(existsSync(backup));
    });
  }
}

for (const mutate of ['symlink', 'dangling', 'permissions', 'file-permissions']) {
  test(`controls forget revalidates after a hook: ${mutate}`, options, async t => {
    const runtime = await adapterRuntime(t, { hook: true });
    const directory = await seed(runtime);
    const outside = await seed(runtime, 'neighbor');
    await plan(runtime, { mutate, outside });
    await expectReply(forget(runtime, 'thread-one'), 409, { error: 'unsafe_thread_path' });
    assert.equal((await calls(runtime)).length, 1);
    assert.equal(await readFile(join(directory, 'state'), 'utf8'), 'synthetic-state');
    assert.equal(await readFile(join(outside, 'state'), 'utf8'), 'synthetic-state');
  });
}

test('controls forget rejects special filesystem objects without invoking hooks', options, async t => {
  const runtime = await adapterRuntime(t, { hook: true });
  const directory = await seed(runtime);
  execFileSync('mkfifo', [join(directory, 'fifo')], { timeout: 2000, stdio: 'ignore' });
  await expectReply(forget(runtime, 'thread-one'), 409, { error: 'unsafe_thread_path' });
  assert.deepEqual(await calls(runtime), []);
  assert.ok(existsSync(join(directory, 'state')));
});

for (const condition of ['wrong-uid', 'unsupported-platform']) {
  test(`controls forget fails closed for ${condition}`, options, async t => {
    const registry = await requireRegistry();
    assert.equal(typeof registry.forgetThread, 'function');
    const runtime = await adapterRuntime(t);
    await seed(runtime);
    const descriptor = Object.getOwnPropertyDescriptor(process, condition === 'wrong-uid' ? 'getuid' : 'platform');
    const key = condition === 'wrong-uid' ? 'getuid' : 'platform';
    const value = condition === 'wrong-uid' ? () => descriptor.value() + 1 : 'win32';
    try {
      Object.defineProperty(process, key, { ...descriptor, value });
      await assert.rejects(registry.forgetThread({ entry: { id: runtime.entryId }, adapter: null }, 'thread-one', runtime.dataRoot), registry.UnsafeThreadPath);
    } finally { Object.defineProperty(process, key, descriptor); }
  });
}
