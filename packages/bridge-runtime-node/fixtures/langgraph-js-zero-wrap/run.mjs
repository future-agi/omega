// Cloud-only acceptance runner. No adapter import at collection time; every case gets a result.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { calculations, answer, text, recallPrompt, rejectionPrompt, noRecall, openModel } from './model-boundary.mjs';
import { modelEnvironment, startChild, requireEntry, runWire, finalText } from './child-wire.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const [runtimeArg, phase, imageId] = process.argv.slice(2);
const results = [], children = [];
const sha = value => createHash('sha256').update(value).digest('hex');
const digest = async file => sha(await readFile(file));
const exec = promisify(execFile);
const runtime = resolve(runtimeArg ?? 'missing-runtime');
const registry = join(dirname(runtime), 'registry.mjs');
const project = join(root, 'project');
const artifact = join(project, 'agent.mjs');
let scratch, manifest, build, binding, fatal = null, runtimeInventory = [];
const counts = () => ({ tests: results.length, passed: results.filter(item => item.status === 'PASS').length,
  failed: results.filter(item => item.status === 'FAIL').length,
  errors: (fatal ? 1 : 0) + results.filter(item => item.error === 'case_execution_failed').length, skipped: 0 });
async function test(id, fn) {
  try { await fn(); results.push({ id, status: 'PASS' }); }
  catch (error) { results.push({ id, status: 'FAIL', error: error.code === 'ERR_ASSERTION' ? 'assertion_failed' : 'case_execution_failed' }); }
}
async function nativeModule(name, subpath = '.') {
  const require = createRequire(join(project, 'package.json'));
  const metadataFile = require.resolve(`${name}/package.json`);
  const metadata = JSON.parse(await readFile(metadataFile));
  const target = metadata.exports[subpath]?.import?.default;
  assert.equal(typeof target, 'string', 'Pinned SDK must expose an ESM import target');
  return import(pathToFileURL(resolve(dirname(metadataFile), target)).href);
}
async function withNative(fn, { gated = false } = {}) {
  const model = await openModel({ gated });
  // Native control process also has only synthetic provider configuration and disabled tracing.
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, modelEnvironment(model.url, scratch));
  try {
    const { agent } = await import(pathToFileURL(artifact).href + '?native=' + randomUUID());
    const graphSdk = await nativeModule('@langchain/langgraph');
    const messages = await nativeModule('@langchain/core', './messages');
    assert.ok(agent instanceof graphSdk.CompiledStateGraph);
    assert.ok(agent.checkpointer === undefined || agent.checkpointer === false);
    return await fn({ agent, graphSdk, messages, model });
  } finally { await model.close(); }
}
async function adapter() {
  const { loadAdapters } = await import(pathToFileURL(registry).href);
  const matches = (await loadAdapters()).filter(item => item.IMPORT_ROOTS.includes('@langchain/langgraph'));
  assert.equal(matches.length, 1, 'Exactly one installed native LangGraph adapter is required');
  return matches[0];
}
async function withChild(fn, { gated = false } = {}) {
  const model = await openModel({ gated });
  const home = await mkdtemp(join(scratch, 'case-'));
  const data = join(home, 'data');
  let child;
  const start = () => startChild({ runtime, project, data, home, modelUrl: model.url, evidence: children });
  try {
    child = await start();
    await fn({ child, model, data, async restart() { await child.stop(); child = await start(); return child; } });
  } finally { await child?.stop(); await model.close(); }
}
function assertToolRequests(audit, calculation) {
  assert.equal(audit.length, 2);
  assert.deepEqual(audit[0].messages.map(message => [message.role, text(message.content)]), [['user', calculation.prompt]]);
  const resultRequest = audit[1];
  const blocks = resultRequest.messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
  const uses = blocks.filter(block => block.type === 'tool_use');
  const observations = blocks.filter(block => block.type === 'tool_result');
  assert.equal(uses.length, 1);
  assert.equal(observations.length, 1);
  assert.equal(uses[0].name, calculation.name);
  assert.deepEqual(uses[0].input, calculation.input);
  assert.equal(observations[0].tool_use_id, uses[0].id);
  assert.equal(text(observations[0].content), calculation.result);
}
async function assertNoHistoryFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    assert.ok(entry.isDirectory(), 'Replay must not write a second history/checkpoint store');
    await assertNoHistoryFiles(join(directory, entry.name));
  }
}
async function replayCase(mode) {
  await withChild(async ({ child, model, data, restart }) => {
    await requireEntry(child);
    const calculation = calculations[0];
    const first = finalText(await runWire(child, { input: calculation.prompt }), answer(calculation));
    const completed = [{ role: 'user', content: calculation.prompt }, { role: 'assistant', content: first }];
    assertToolRequests(model.audit, calculation);
    child = await restart();
    await requireEntry(child);
    const history = mode === 'replay' ? completed : [];
    const expected = mode === 'replay' ? `Previous result: ${first}` : noRecall;
    const frames = await runWire(child, { input: recallPrompt, history, previous: mode === 'replay' ? first : null,
      threadId: mode === 'other' ? 'thread-b' : 'thread-a' });
    finalText(frames, expected);
    const recallRequests = model.audit.slice(2);
    assert.equal(recallRequests.length, 1);
    assert.deepEqual(recallRequests[0].messages.map(message => ({ role: message.role, content: text(message.content) })),
      [...history, { role: 'user', content: recallPrompt }], 'Completed pairs and current input exactly once');
    assert.equal(model.failures.length, 0);
    await assertNoHistoryFiles(data);
  });
}

try {
  assert.ok(['BASE', 'FINAL'].includes(phase));
  assert.match(imageId ?? '', /^sha256:[a-f0-9]{64}$/);
  const [major, minor] = process.versions.node.split('.').map(Number);
  assert.ok(major > 22 || major === 22 && minor >= 18);
  scratch = await mkdtemp('/tmp/langgraph-zero-');
  manifest = JSON.parse(await readFile(join(root, 'TEST-MANIFEST-r1.json')));
  build = JSON.parse(await readFile(join(root, 'BUILD-RECORD.json')));
  binding = { manifestSha256: await digest(join(root, 'TEST-MANIFEST-r1.json')),
    sourceBeforeSha256: await digest(join(root, 'source/agent.ts')),
    compiledBeforeSha256: await digest(artifact), runtimeSha256: await digest(runtime), registrySha256: await digest(registry) };
  assert.equal(binding.runtimeSha256, manifest.baseline.runtimeSha256);
  assert.equal(binding.registrySha256, manifest.baseline.registrySha256);
  // Bind installed adapter bytes, including the BASE inventory with no native adapter.
  const adapterDirectory = join(dirname(runtime), 'adapters');
  let adapterFiles = [];
  try { adapterFiles = (await readdir(adapterDirectory)).filter(name => /^[A-Za-z0-9][A-Za-z0-9_-]*\.(mjs|cjs|js|ts|mts|cts)$/.test(name)).sort(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const name of adapterFiles) runtimeInventory.push({ artifact: `installed-adapters/${name}`, sha256: await digest(join(adapterDirectory, name)) });

  await test('N1.source-build-esm-identity', async () => {
    for (const file of manifest.files) assert.equal(await digest(join(root, file.path)), file.sha256, 'Frozen fixture bytes');
    assert.equal(binding.sourceBeforeSha256, manifest.source.agentSha256);
    assert.equal(build.sourceBeforeSha256, binding.sourceBeforeSha256);
    assert.equal(build.sourceAfterSha256, binding.sourceBeforeSha256);
    assert.equal(build.compiledArtifactSha256, binding.compiledBeforeSha256);
    assert.equal(build.lockSha256, await digest(join(root, 'package-lock.json')));
    assert.deepEqual(build.sdkVersions, manifest.sdkPins);
    assert.equal(build.bundled, false);
    assert.deepEqual((await readdir(project)).sort(), ['agent.mjs', 'package.json']);
    const source = await readFile(join(root, 'source/agent.ts'), 'utf8');
    const definition = await readFile(join(root, 'source/upstream-definition.txt'), 'utf8');
    assert.equal(source, definition + 'export { agent };\n');
    await withNative(async ({ agent, graphSdk, model }) => {
      const require = createRequire(join(project, 'package.json'));
      const cjs = require('@langchain/langgraph');
      assert.notEqual(graphSdk.CompiledStateGraph, cjs.CompiledStateGraph, 'ESM and CJS constructors must not be conflated');
      assert.equal(agent instanceof cjs.CompiledStateGraph, false);
      assert.equal(model.audit.length, 0);
    });
  });
  await test('N2.native-calculator-json', async () => {
    for (const calculation of calculations) await withNative(async ({ agent, messages, model }) => {
      const state = await agent.invoke({ messages: [new messages.HumanMessage(calculation.prompt)] }, { signal: AbortSignal.timeout(12000) });
      assert.equal(state.llmCalls, 2);
      assert.deepEqual(state.messages.map(message => message.getType()), ['human', 'ai', 'tool', 'ai']);
      assert.ok(state.messages[0] instanceof messages.HumanMessage);
      assert.ok(state.messages[1] instanceof messages.AIMessage);
      assert.ok(state.messages[2] instanceof messages.ToolMessage);
      assert.equal(text(state.messages[2].content), calculation.result);
      assert.equal(text(state.messages.at(-1).content), answer(calculation));
      assertToolRequests(model.audit, calculation);
      assert.ok(model.audit.every(request => request.stream === false));
      assert.equal(model.failures.length, 0);
    });
  });
  await test('N3.native-replay-messages', async () => withNative(async ({ agent, messages, model }) => {
    const calculation = calculations[0];
    const input = [new messages.HumanMessage(calculation.prompt), new messages.AIMessage(answer(calculation)), new messages.HumanMessage(recallPrompt)];
    const state = await agent.invoke({ messages: input }, { signal: AbortSignal.timeout(12000) });
    assert.deepEqual(state.messages.map(message => message.getType()), ['human', 'ai', 'human', 'ai']);
    assert.equal(text(state.messages.at(-1).content), `Previous result: ${answer(calculation)}`);
    assert.deepEqual(model.audit[0].messages.map(message => [message.role, text(message.content)]),
      [['user', calculation.prompt], ['assistant', answer(calculation)], ['user', recallPrompt]]);
    assert.equal(model.audit.length, 1);
    assert.equal(model.failures.length, 0);
  }));
  await test('N4.native-stream-messages-values-gate', async () => withNative(async ({ agent, messages, model }) => {
    const calculation = calculations[1];
    const chunks = [];
    let lastState, valueCount = 0;
    const stream = await agent.stream({ messages: [new messages.HumanMessage(calculation.prompt)] }, { streamMode: ['messages', 'values'], signal: AbortSignal.timeout(12000) });
    for await (const [mode, value] of stream) {
      if (mode === 'values') { lastState = value; valueCount++; }
      else if (mode === 'messages') {
        const [chunk, metadata] = value;
        if (chunk instanceof messages.AIMessageChunk && text(chunk.content)) {
          assert.equal(metadata.langgraph_node, 'llmCall');
          chunks.push(text(chunk.content));
          if (!model.gate.released) model.releaseText();
        }
      } else assert.fail('Unexpected native stream mode');
    }
    assert.ok(valueCount >= 3);
    assert.equal(chunks.join(''), answer(calculation));
    assert.ok(messages.AIMessage.isInstance(lastState.messages.at(-1)));
    assert.equal(text(lastState.messages.at(-1).content), answer(calculation));
    assert.equal(lastState.llmCalls, 2);
    assert.ok(model.gate.released && !model.gate.timedOut);
    assertToolRequests(model.audit, calculation);
    assert.ok(model.audit.every(request => request.stream === true));
    assert.equal(model.failures.length, 0);
  }, { gated: true }));

  await test('A1.metadata-without-optional-sdk', async () => {
    const isolated = await mkdtemp(join(scratch, 'metadata-'));
    await copyFile(registry, join(isolated, 'registry.mjs'));
    await mkdir(join(isolated, 'adapters'));
    for (const name of adapterFiles) await copyFile(join(adapterDirectory, name), join(isolated, 'adapters', name));
    const result = await exec(process.execPath, [join(root, 'metadata-probe.mjs'), join(isolated, 'registry.mjs')], {
      cwd: isolated, env: { HOME: scratch }, timeout: 10000, maxBuffer: 1048576,
    });
    const metadata = JSON.parse(result.stdout);
    assert.equal(metadata.sdkAbsent, true);
    assert.equal(metadata.adapters.filter(item => item.roots.includes('@langchain/langgraph')).length, 1);
  });
  await test('A2.native-identity-public-alias-distinct-impostor', async () => withNative(async ({ agent, graphSdk, model }) => {
    const selected = await adapter();
    const second = agent.builder.compile();
    assert.ok(second instanceof graphSdk.CompiledStateGraph);
    assert.notEqual(second, agent);
    const impostor = { constructor: { name: 'CompiledStateGraph' }, async invoke() { throw new Error('Impostor must not execute'); }, stream() { throw new Error('Impostor must not execute'); } };
    const found = await selected.find(Object.freeze({ __name__: 'agent', __file__: artifact,
      agent, alpha: agent, zAlias: agent, beta: second, impostor, _private: second }));
    assert.deepEqual(found.map(item => item.entry.id).sort(), ['agent.agent', 'agent.beta']);
    assert.equal(found.find(item => item.entry.id === 'agent.agent').agent, agent);
    assert.equal(found.find(item => item.entry.id === 'agent.beta').agent, second);
    const hidden = await selected.find(Object.freeze({ __name__: 'agent', __file__: artifact, _private: agent, impostor }));
    assert.deepEqual(hidden, []);
    assert.equal(model.audit.length, 0, 'Detection must not perform inference');
  }));
  await test('A3.configured-checkpointer-rejected-before-inference', async () => withNative(async ({ agent, model }) => {
    const selected = await adapter();
    // Separate genuine compiled object; never alter the official graph or inject a saver.
    const configured = agent.builder.compile({ checkpointer: true });
    assert.equal(configured.checkpointer, true);
    await assert.rejects(async () => selected.find(Object.freeze({ __name__: 'configured', __file__: artifact, agent: configured })));
    assert.equal(configured.checkpointer, true, 'Adapter must not disable user checkpoint configuration');
    assert.equal(model.audit.length, 0);
  }));
  await test('C1.child-discovery-no-positional-target', async () => withChild(async ({ child, model }) => {
    await requireEntry(child);
    assert.equal(model.audit.length, 0);
  }));
  await test('C2.child-replay-restart-exactly-once', () => replayCase('replay'));
  await test('C2.child-empty-history-no-recall', () => replayCase('empty'));
  await test('C2.child-other-thread-no-recall', () => replayCase('other'));
  await test('C3.child-native-calculators-stream-gate', async () => {
    for (const calculation of calculations) await withChild(async ({ child, model }) => {
      await requireEntry(child);
      const frames = await runWire(child, { input: calculation.prompt }, frame => {
        if (frame.event === 'message' && frame.payload.text && !model.gate.released) model.releaseText();
      });
      finalText(frames, answer(calculation));
      assert.ok(model.gate.released && !model.gate.timedOut);
      assertToolRequests(model.audit, calculation);
      assert.ok(model.audit.every(request => request.stream === true));
      assert.equal(model.failures.length, 0);
    }, { gated: true });
  });
  await test('C3.child-content-lane-false-no-sidechannel', async () => withChild(async ({ child, model }) => {
    await requireEntry(child);
    const calculation = calculations[2];
    const frames = await runWire(child, { input: calculation.prompt, contentLane: false });
    finalText(frames, answer(calculation), false);
    assertToolRequests(model.audit, calculation);
    assert.equal(model.failures.length, 0);
  }));
  await test('E1.child-model-error-generic-no-fake-final', async () => withChild(async ({ child, model }) => {
    await requireEntry(child);
    const frames = await runWire(child, { input: rejectionPrompt });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].event, 'error');
    assert.equal(frames[0].payload.code, 'adapter_failed');
    assert.match(frames[0].payload.message, /^Agent execution failed: \w+(?:: [\w ]+)?(?: \([\w./-]+:\d+\))?$/);
    assert.ok(model.audit.length >= 1 && model.audit.length <= 3);
    assert.equal(model.failures.length, 0);
  }));
  await test('S1.child-idle-controls', async () => withChild(async ({ child, model }) => {
    const cancel = await child.request('/runs/fixture-run/cancel', { method: 'POST' });
    assert.equal(cancel.status, 404);
    assert.deepEqual(await cancel.json(), { error: 'run_not_active' });
    const forget = await child.request('/threads/fixture-thread', { method: 'DELETE' });
    assert.equal(forget.status, 200);
    assert.deepEqual(await forget.json(), { status: 'forgotten' });
    assert.equal(model.audit.length, 0);
  }));
} catch { fatal = 'proof_setup_failed'; }
finally {
  if (binding) {
    try {
      binding.sourceAfterSha256 = await digest(join(root, 'source/agent.ts'));
      binding.compiledAfterSha256 = await digest(artifact);
      binding.runtimeAfterSha256 = await digest(runtime);
      binding.registryAfterSha256 = await digest(registry);
      assert.equal(binding.sourceAfterSha256, binding.sourceBeforeSha256);
      assert.equal(binding.compiledAfterSha256, binding.compiledBeforeSha256);
      assert.equal(binding.runtimeAfterSha256, binding.runtimeSha256);
      assert.equal(binding.registryAfterSha256, binding.registrySha256);
    } catch { fatal = 'proof_bytes_changed'; }
  }
  if (scratch) { try { await rm(scratch, { recursive: true, force: true }); } catch { fatal = 'proof_cleanup_failed'; } }
  const failedIds = results.filter(item => item.status === 'FAIL').map(item => item.id).sort();
  const expectedRedIds = phase === 'BASE' ? manifest?.expectedRedIds ?? [] : [];
  const complete = results.length === manifest?.cases.length && new Set(results.map(item => item.id)).size === results.length &&
    results.every((item, index) => item.id === manifest.cases[index].id);
  const partitionMatched = complete && counts().errors === 0 && JSON.stringify(failedIds) === JSON.stringify([...expectedRedIds].sort());
  const summary = { kind: 'langgraph-zero-proof', phase, imageId, node: process.versions.node,
    ...counts(), complete, partitionMatched, fatal, results, failedIds, expectedRedIds,
    binding, sdkVersions: build?.sdkVersions, lockSha256: build?.lockSha256,
    inventory: build?.inventory, compiledArtifact: build?.compiledArtifact,
    runtimeInventory, children, limits: ['caller-mediated replay only', 'idle controls only, not native cancellation or checkpoint deletion', 'no deployment build integration proof'] };
  process.stdout.write(JSON.stringify(summary) + '\n');
  // An expected BASE RED remains a nonzero process result. Only the exact partition certifies RED.
  process.exitCode = fatal || !complete || !partitionMatched || counts().failed ? 1 : 0;
}
