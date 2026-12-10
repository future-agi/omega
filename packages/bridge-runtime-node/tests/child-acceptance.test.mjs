import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  api, fixtureRoot, hashFile, packageRoot, put, request, requireRuntime, run,
  runtimeHashes, startRuntime, workspace,
} from './helpers.mjs';

function oneFinal(frames) {
  assert.equal(frames.length, 1, 'Explicit callable must emit exactly one frame');
  assert.equal(frames[0].kind, 'final');
  return frames[0].payload.output;
}

// Separate real child processes and records for synchronous and Promise callables.
for (const mode of ['sync', 'async']) {
  test(`real Node child ${mode}: health, one entry, two replayed turns and fresh-thread isolation`, { timeout: 25000 }, async t => {
    const original = join(fixtureRoot, 'callables', `${mode}.mjs`);
    const proof = {
      schema: 'node-bridge-child-acceptance/1', callable: mode,
      status: 'NOT_RUN', reason: 'MISSING_RUNTIME',
      scope: 'caller-mediated replay; not native SDK state, StudioDocker, or activation wiring',
      sourceHashes: {},
      checks: { health: false, oneUsableEntry: false, firstTurn: false, secondTurnRetainsFirst: false,
        freshThreadExcludesFirst: false, originalBodyUnchanged: false, sourceFilesUnchanged: false },
      results: { completedTurns: 0 }, cleanup: { started: false, closed: false },
    };
    let runtime;
    let copied;
    try {
      proof.sourceHashes = { ...(await runtimeHashes()), [`fixtures/callables/${mode}.mjs`]: await hashFile(original) };
      // A missing implementation fails inside this test, not during module collection.
      if (existsSync(join(packageRoot, 'src/runtime.mjs'))) proof.reason = 'NOT_STARTED';
      requireRuntime();
      const projectRoot = await workspace(t);
      copied = await put(projectRoot, 'agent.mjs', await readFile(original));
      proof.sourceHashes['project/agent.mjs'] = await hashFile(copied);
      assert.equal(proof.sourceHashes['project/agent.mjs'], proof.sourceHashes[`fixtures/callables/${mode}.mjs`]);
      proof.status = 'RUNNING';
      proof.reason = null;
      runtime = await startRuntime(t, {
        projectRoot, target: 'agent.mjs:invoke',
        onLifecycle(event) { proof.cleanup[event] = true; },
      });
      const health = await runtime.http(`${api}/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ready: true });
      proof.checks.health = true;

      const described = await runtime.http(`${api}/describe`);
      assert.equal(described.status, 200);
      const catalog = await described.json();
      assert.equal(catalog.protocol, 'omega-bridge/1');
      assert.equal(catalog.entries.length, 1);
      const selected = catalog.entries[0];
      assert.equal(typeof selected.id, 'string');
      assert.match(selected.id, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
      assert.equal(selected.state, 'replay');
      assert.equal(selected.interrupts, false);
      assert.ok(!selected.loadError);
      proof.checks.oneUsableEntry = true;

      const first = request({ entryId: selected.id, runId: `${mode}-one`, threadId: 'replayed-thread',
        input: { marker: 'first-turn-marker' }, history: [] });
      const firstOutput = oneFinal(await run(runtime, first));
      assert.deepEqual(firstOutput.markers, ['first-turn-marker']);
      assert.deepEqual(firstOutput.originalRequest, first);
      proof.checks.firstTurn = true;
      proof.results.completedTurns++;

      const second = request({ entryId: selected.id, runId: `${mode}-two`, threadId: first.threadId,
        input: { marker: 'second-turn-marker' }, history: [
          { role: 'user', content: first.input }, { role: 'assistant', content: firstOutput },
        ] });
      const secondOutput = oneFinal(await run(runtime, second));
      assert.deepEqual(secondOutput.markers, ['first-turn-marker', 'second-turn-marker']);
      assert.deepEqual(secondOutput.originalRequest, second);
      proof.checks.secondTurnRetainsFirst = true;
      proof.results.completedTurns++;

      const fresh = request({ entryId: selected.id, runId: `${mode}-fresh`, threadId: 'fresh-thread',
        input: { marker: 'fresh-turn-marker' }, history: [] });
      const freshOutput = oneFinal(await run(runtime, fresh));
      assert.deepEqual(freshOutput.markers, ['fresh-turn-marker']);
      assert.ok(!freshOutput.markers.includes('first-turn-marker'));
      assert.deepEqual(freshOutput.originalRequest, fresh);
      proof.checks.freshThreadExcludesFirst = true;
      proof.checks.originalBodyUnchanged = true;
      proof.results.completedTurns++;
      assert.equal(await hashFile(original), proof.sourceHashes[`fixtures/callables/${mode}.mjs`]);
      assert.equal(await hashFile(copied), proof.sourceHashes['project/agent.mjs']);
      assert.deepEqual(await runtimeHashes(), {
        'src/registry.mjs': proof.sourceHashes['src/registry.mjs'],
        'src/runtime.mjs': proof.sourceHashes['src/runtime.mjs'],
      });
      proof.checks.sourceFilesUnchanged = true;
      proof.status = 'PASSED';
    } catch (error) {
      if (proof.reason !== 'MISSING_RUNTIME') {
        proof.status = 'FAILED';
        proof.reason = 'ASSERTION_OR_RUNTIME_FAILURE';
      }
      throw error;
    } finally {
      try {
        if (runtime) {
          await runtime.close();
          assert.ok(runtime.isClosed(), 'Acceptance child must be closed');
          proof.cleanup.closed = true;
        }
      } catch (error) {
        proof.status = 'FAILED';
        proof.reason = 'CHILD_CLEANUP_FAILED';
        throw error;
      } finally {
        // No request contents, environment values, credentials, logs, or exception text.
        if (process.env.NODE_BRIDGE_PROOF_DIR) {
          await mkdir(process.env.NODE_BRIDGE_PROOF_DIR, { recursive: true });
          await writeFile(join(process.env.NODE_BRIDGE_PROOF_DIR, `node-child-${mode}.json`),
            JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
        }
      }
    }
  });
}
