import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { api, deadline, events, run, runtimeHashes } from './helpers.mjs';
import { accepted, adapterRuntime, bodyFor, callableRuntime, calls, cancel, collect, expectReply,
  forget, live, released, seed, threadDir, waitFor } from '../fixtures/controls/harness.mjs';

async function record(name, action) {
  const proof = { schema: 'node-controls-child/1', name, status: 'NOT_RUN',
    scope: 'real Node child; synthetic cooperative code; not StudioDocker or native SDK/provider termination',
    sourceHashes: await runtimeHashes(), cancelledWithinMs: null, finallyBeforeTerminal: false };
  try {
    await action(proof);
    proof.status = 'PASSED';
  } catch (error) {
    proof.status = 'FAILED';
    throw error;
  } finally {
    if (process.env.NODE_BRIDGE_PROOF_DIR) {
      await mkdir(process.env.NODE_BRIDGE_PROOF_DIR, { recursive: true });
      await writeFile(join(process.env.NODE_BRIDGE_PROOF_DIR, `${name}.json`), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
    }
  }
}

for (const kind of ['adapter', 'callable']) {
  for (const mode of ['wait', 'checkpoint']) {
    test(`child controls C4 ${kind} ${mode}: runtime cancelled within 5000ms after finally`, { timeout: 20000 }, async t => {
      await record(`c4-${kind}-${mode}`, async proof => {
        const runtime = kind === 'adapter' ? await adapterRuntime(t) : await callableRuntime(t);
        const body = bodyFor(runtime, { input: { mode } });
        const stream = kind === 'adapter' ? (await live(runtime, body)).stream
          : events(await runtime.http(`${api}/runs`, { method: 'POST', body }));
        await waitFor(body.input.started);
        const start = performance.now();
        await accepted(runtime, body.runId);
        const next = await deadline(stream.next(), 5000, 'No runtime cancelled terminal within C4 bound');
        proof.cancelledWithinMs = performance.now() - start;
        assert.ok(proof.cancelledWithinMs <= 5000);
        assert.deepEqual(next, { value: { kind: 'cancelled', payload: {} }, done: false });
        assert.ok(existsSync(body.input.closed), 'Finally marker must precede terminal observation');
        proof.finallyBeforeTerminal = true;
        assert.deepEqual(await collect(stream), [], 'No trailing frames');
        await expectReply(cancel(runtime, body.runId), 404, { error: 'run_not_active' });
        assert.deepEqual(await runtimeHashes(), proof.sourceHashes);
      });
    });
  }
}

test('child controls uncooperative callable stays reserved until its real promise settles', { timeout: 20000 }, async t => {
  const runtime = await callableRuntime(t);
  const release = join(runtime.projectRoot, 'release');
  const body = bodyFor(runtime, { input: { release }, extra: { untouched: true } });
  const stream = events(await runtime.http(`${api}/runs`, { method: 'POST', body }));
  try {
    await waitFor(body.input.started);
    await accepted(runtime, body.runId);
    await expectReply(runtime.http(`${api}/runs`, { method: 'POST', body }), 409, { error: 'run_active' });
    await expectReply(forget(runtime, body.threadId), 409, { error: 'thread_busy' });
    assert.ok(!existsSync(body.input.closed));
    await released(release);
    assert.deepEqual(await collect(stream), [{ kind: 'cancelled', payload: {} }]);
    assert.ok(existsSync(body.input.closed));
  } finally { await released(release); }
});

test('child controls wholly synchronous callable has bounded completion not blocking-JS preemption', { timeout: 20000 }, async t => {
  const runtime = await callableRuntime(t, `
    import { writeFileSync } from 'node:fs';
    export function invoke(body) {
      writeFileSync(body.input.started, 'started');
      try {
        const end = Date.now() + 350;
        while (Date.now() < end) Math.sqrt(Date.now());
        return body;
      } finally { writeFileSync(body.input.closed, 'closed'); }
    }
  `);
  const body = bodyFor(runtime, { extra: { unchanged: true } });
  const result = run(runtime, body);
  await waitFor(body.input.started);
  const cancellation = cancel(runtime, body.runId);
  assert.deepEqual(await result, [{ kind: 'final', payload: { output: body } }]);
  assert.ok(existsSync(body.input.closed));
  const response = await cancellation;
  assert.ok([404, 409].includes(response.status), 'A blocked event loop cannot accept cancellation before normal completion');
  assert.deepEqual(await response.json(), { error: response.status === 404 ? 'run_not_active' : 'run_finishing' });
});

for (const hook of [false, true]) {
  test(`child controls F1 private thread forget preserves neighbors: hook=${hook}`, { timeout: 20000 }, async t => {
    await record(`f1-hook-${hook}`, async proof => {
      const runtime = await adapterRuntime(t, { hook });
      const target = await seed(runtime, 'forget-target');
      const sibling = await seed(runtime, 'keep-neighbor');
      await expectReply(forget(runtime, 'forget-target'), 200, { status: 'forgotten' });
      assert.ok(!existsSync(target));
      assert.ok(existsSync(join(sibling, 'state')));
      await expectReply(forget(runtime, 'forget-target'), 200, { status: 'forgotten' });
      assert.ok(!existsSync(threadDir(runtime, runtime.entryId, 'forget-target')));
      proof.hookCalls = (await calls(runtime)).length;
      assert.equal(proof.hookCalls, hook ? 2 : 0);
      proof.neighborPreserved = true;
      proof.targetAbsent = true;
      assert.deepEqual(await runtimeHashes(), proof.sourceHashes);
    });
  });
}
