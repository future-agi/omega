// CLOUD ONLY. This exercises the installed package, not a replacement runtime/registry.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ToolLoopAgent } from 'ai';
import { installModel, messageText } from './model-preload.mjs';
import { weatherAgent } from './project/weather-agent.ts';

const fixture = path.dirname(fileURLToPath(import.meta.url));
const runtime = '/opt/bridge-runtime-node/src/runtime.mjs';
const registryFile = '/opt/bridge-runtime-node/src/registry.mjs';
const project = path.join(fixture, 'project');
const entryId = 'weather-agent.weatherAgent';
const require = createRequire(import.meta.url);
const manifestFile = path.join(fixture, 'TEST-MANIFEST-r1.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const log = (name, value) => console.log(name + ' ' + JSON.stringify(value));
const registry = await import(pathToFileURL(registryFile).href);
const watchdog = setTimeout(() => { log('P58_FATAL', { reason: 'suite_timeout' }); process.exit(2); }, 180000);

function fingerprint() {
  const walk = directory => readdirSync(directory, { withFileTypes: true }).flatMap(item => {
    assert.ok(!item.isSymbolicLink(), 'No fixture symlinks');
    const file = path.join(directory, item.name);
    return item.isDirectory() ? walk(file) : [path.relative(fixture, file)];
  });
  const members = Object.fromEntries(walk(fixture).sort().map(file => [file, sha(readFileSync(path.join(fixture, file)))]));
  assert.deepEqual(Object.keys(members).sort(), [...manifest.members.map(member => member.path), 'TEST-MANIFEST-r1.json'].sort());
  for (const member of manifest.members) assert.equal(members[member.path], member.sha256, member.path);
  return members;
}
const before = fingerprint();
log('P58_HASHES_BEFORE', before);
log('P58_INVENTORY', { node: process.version, lockSha256: sha(readFileSync('/opt/package-lock.json')),
  packages: json('/opt/dependency-inventory.json'), runtimeSha256: sha(readFileSync(runtime)),
  registrySha256: sha(readFileSync(registryFile)), aiEntrySha256: sha(readFileSync(require.resolve('ai'))) });

async function adapter() {
  const found = (await registry.loadAdapters()).filter(item => item.IMPORT_ROOTS.includes('ai'));
  assert.equal(found.length, 1, 'P58 requires one installed ai adapter; absence is an assertion, not an import failure');
  return found[0];
}
async function native(input) {
  const events = [], parts = [];
  installModel({ observe: event => events.push(event) });
  const result = await weatherAgent.stream({ messages: [{ role: 'user', content: input }] });
  let thrown;
  try { for await (const part of result.fullStream) parts.push(part); } catch (error) { thrown = error; }
  const [text] = await Promise.allSettled([result.text]);
  return { events, parts, thrown, text };
}
function toolEvidence(events, current) {
  const observations = events.filter(event => event.kind === 'prompt' && event.current === current);
  assert.equal(observations.length, 3, 'Native weather + conversion + final must take three calls');
  const last = observations[2].prompt.flatMap(message => Array.isArray(message.content) ? message.content : []);
  const calls = last.filter(part => part.type === 'tool-call');
  const results = last.filter(part => part.type === 'tool-result');
  assert.deepEqual(calls.map(call => call.toolName), ['weather', 'convertFahrenheitToCelsius']);
  assert.deepEqual(results.map(result => result.toolName), ['weather', 'convertFahrenheitToCelsius']);
  const actual = results[0].output.value;
  assert.ok(Number.isInteger(actual.temperature) && actual.temperature >= 62 && actual.temperature <= 82);
  assert.deepEqual(calls[1].input, { temperature: actual.temperature });
  assert.equal(results[1].output.value.celsius, Math.round((actual.temperature - 32) * (5 / 9)));
  log('P58_TOOL_EVIDENCE', { current, fahrenheit: actual.temperature, celsius: results[1].output.value.celsius });
}
async function waitUntil(predicate, description) {
  const end = Date.now() + 8000;
  while (Date.now() < end) { if (await predicate()) return; await delay(20); }
  assert.fail(description);
}
async function child(data = mkdtempSync('/tmp/p58-data-')) {
  const server = createServer();
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const token = randomUUID(), events = [];
  const argv = ['--import', path.join(fixture, 'model-preload.mjs'), runtime];
  const processChild = spawn(process.execPath, argv, { cwd: project,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/p58-home',
      OMEGA_BRIDGE_PROTOCOL: 'omega-bridge/1', OMEGA_BRIDGE_PORT: String(port),
      OMEGA_BRIDGE_TOKEN: token, OMEGA_BRIDGE_DATA: data },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  // Drain diagnostics; never use them as model context or a source of successful evidence.
  processChild.stderr.resume();
  processChild.on('message', event => { if (event?.channel === 'p58-model') events.push(event); });
  const base = `http://127.0.0.1:${port}/omega-bridge/v1`;
  const request = (route, options = {}, authorized = true) => fetch(base + route, {
    ...options, signal: AbortSignal.timeout(12000),
    headers: { ...(authorized ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
  });
  const stop = async () => {
    if (processChild.exitCode !== null || processChild.signalCode !== null) return;
    const exited = once(processChild, 'exit'); processChild.kill('SIGTERM');
    const timer = setTimeout(() => processChild.kill('SIGKILL'), 1000);
    try { await exited; } finally { clearTimeout(timer); }
  };
  try {
    await waitUntil(async () => {
      assert.equal(processChild.exitCode, null, 'Installed child must remain running');
      try { return (await request('/health')).status === 200; } catch { return false; }
    }, 'Installed child did not become healthy');
  } catch (error) { await stop(); throw error; }
  return { request, stop, events, data, processChild };
}
async function withChild(action) {
  const instance = await child();
  try { return await action(instance); } finally { await instance.stop(); }
}
async function selected(instance) {
  const response = await instance.request('/describe'); assert.equal(response.status, 200);
  const description = await response.json();
  const entry = description.entries.find(item => item.id === entryId);
  assert.ok(entry, 'P58 native no-target entry must be discoverable');
  assert.equal(entry.framework, 'ai'); assert.equal(entry.state, 'replay');
  assert.equal(entry.interrupts, false); assert.ok(entry.streams.includes('message'));
  assert.deepEqual(entry.requiredEnv, []); assert.equal(entry.loadError, undefined);
  return entry;
}
async function run(instance, input, { history = [], threadId = 'thread-a', contentLane = true, onFrame } = {}) {
  const response = await instance.request('/runs', { method: 'POST', body: JSON.stringify({
    runId: randomUUID(), entryId, threadId, input, history, previous: null,
    resume: null, traceparent: '', contentLane,
  }) });
  assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const frames = [], decoder = new TextDecoder(); let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      const lines = block.split('\n');
      const event = lines.find(line => line.startsWith('event: '))?.slice(7);
      const payload = JSON.parse(lines.find(line => line.startsWith('data: '))?.slice(6));
      const frame = { event, payload }; frames.push(frame);
      if (onFrame) await onFrame(frame);
    }
  }
  assert.equal(buffer + decoder.decode(), '');
  assert.equal(frames.filter(frame => ['final', 'error', 'interrupt'].includes(frame.event)).length, 1);
  assert.ok(['final', 'error', 'interrupt'].includes(frames.at(-1)?.event));
  const barrier = randomUUID(); instance.processChild.send({ channel: 'p58-flush', id: barrier });
  await waitUntil(() => instance.events.some(event => event.kind === 'flush' && event.id === barrier), 'Observation barrier failed');
  if (frames.at(-1).event === 'final') {
    const terminals = instance.events.filter(event => event.kind === 'model-terminal' && event.current === input);
    assert.equal(terminals.length, 1, 'Exactly one native final text observation');
    assert.equal(frames.at(-1).payload.output, terminals[0].text, 'Final equals actual native model text');
  }
  const noHistoryFiles = directory => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      assert.ok(item.isDirectory() && !item.isSymbolicLink(), 'No second durable history copy');
      noHistoryFiles(path.join(directory, item.name));
    }
  };
  noHistoryFiles(instance.data);
  log('P58_WIRE', { input, threadId, contentLane, frames });
  return frames;
}
function successful(frames, contentLane = true) {
  const final = frames.at(-1); assert.equal(final.event, 'final');
  assert.equal(typeof final.payload.output, 'string'); assert.equal(Object.hasOwn(final.payload, 'save'), false);
  const messages = frames.filter(frame => frame.event === 'message');
  if (contentLane) assert.equal(messages.map(frame => frame.payload.text).join(''), final.payload.output);
  else assert.equal(messages.length, 0);
  return final.payload.output;
}
function historyEvidence(events, current, history) {
  const prompts = events.filter(event => event.kind === 'prompt' && event.current === current);
  assert.equal(prompts.length, 3);
  for (const observation of prompts) {
    const usersAndText = observation.prompt.filter(message => ['user', 'assistant'].includes(message.role))
      .map(message => ({ role: message.role, content: messageText(message) })).filter(message => message.content !== '');
    assert.deepEqual(usersAndText, [...history, { role: 'user', content: current }], 'Each caller pair exactly once, current input separate');
    assert.deepEqual(observation.controlNames, []);
    assert.equal(observation.argv.length, 2); assert.equal(observation.argv[1], runtime); assert.equal(observation.cwd, project);
  }
  log('P58_HISTORY', { current, historyPairs: history.length / 2, observations: prompts.length,
    promptHashes: prompts.map(event => sha(JSON.stringify(event.prompt))) });
}

const tests = [
  ['P58_CONTROL_PROVENANCE_VERSION', async () => {
    const [major, minor] = process.versions.node.split('.').map(Number);
    assert.ok(major > 22 || major === 22 && minor >= 18);
    assert.equal(json(require.resolve('ai/package.json')).version, '7.0.173');
    assert.equal(json(require.resolve('zod/package.json')).version, '4.1.12');
    const aiRoot = path.dirname(require.resolve('ai/package.json'));
    assert.equal(sha(readFileSync(path.join(aiRoot, 'dist/index.d.ts'))), manifest.sdkFiles['dist/index.d.ts']);
    assert.equal(sha(readFileSync(path.join(aiRoot, 'dist/test/index.js'))), manifest.sdkFiles['dist/test/index.js']);
    assert.equal(sha(readFileSync(path.join(aiRoot, 'LICENSE'))), manifest.sdkFiles.LICENSE);
    for (const anchor of [path.join(project, 'weather-agent.ts'), runtime]) {
      assert.equal(createRequire(anchor).resolve('ai'), require.resolve('ai'), 'One actual SDK identity for project, model and adapter');
    }
    const definition = readFileSync(path.join(fixture, 'source/official-definition.txt'), 'utf8');
    assert.equal(readFileSync(path.join(project, 'weather-agent.ts'), 'utf8'), definition + 'export { weatherAgent };\n');
    assert.ok(weatherAgent instanceof ToolLoopAgent);
    assert.strictEqual((await import('./export-example.mjs')).weatherAgent, weatherAgent);
  }],
  ['P58_CONTROL_NATIVE_WEATHER_LOOP', async () => {
    const result = await native('P58 native control');
    assert.equal(result.thrown, undefined); assert.equal(result.text.status, 'fulfilled');
    toolEvidence(result.events, 'P58 native control');
    assert.equal(result.parts.filter(part => part.type === 'tool-result').length, 2);
    assert.equal(result.parts.filter(part => part.type === 'text-delta').map(part => part.text).join(''), result.text.value);
  }],
  ['P58_CONTROL_NATIVE_TOOL_VALIDATION', async () => {
    const result = await native('P58:invalid-tool');
    assert.ok(result.parts.some(part => part.type === 'tool-error' || part.type === 'tool-call' && part.invalid === true));
    assert.equal(result.parts.some(part => part.type === 'tool-result' && part.toolName === 'weather'), false);
  }],
  ['P58_CONTROL_NATIVE_STREAM_FAILURES', async () => {
    for (const input of ['P58:error', 'P58:abort']) {
      const result = await native(input);
      assert.ok(result.thrown || result.parts.some(part => ['error', 'abort'].includes(part.type)), 'Native stream must expose provider failure');
      assert.ok(result.events.some(event => event.kind === 'provider-failure'));
      assert.equal(result.events.some(event => event.kind === 'model-terminal'), false);
    }
  }],
  ['P58_CONTROL_RUNTIME_AUTH_IDLE_CONTROLS', () => withChild(async instance => {
    assert.equal((await instance.request('/health', {}, false)).status, 401);
    assert.equal((await instance.request('/describe', {}, false)).status, 401);
    assert.equal((await instance.request('/runs', { method: 'POST', body: '{}' }, false)).status, 401);
    const cancel = await instance.request('/runs/no-run/cancel', { method: 'POST' });
    assert.equal(cancel.status, 404);
    assert.deepEqual(await cancel.json(), { error: 'run_not_active' });
    const forget = await instance.request('/threads/no-thread', { method: 'DELETE' });
    assert.equal(forget.status, 200);
    assert.deepEqual(await forget.json(), { status: 'forgotten' });
  })],
  ['P58_C1_OPTIONAL_METADATA', async () => {
    await adapter();
    const isolated = mkdtempSync('/tmp/p58-no-sdk-');
    cpSync('/opt/bridge-runtime-node/src', path.join(isolated, 'src'), { recursive: true });
    const probe = createRequire(path.join(isolated, 'probe.mjs'));
    assert.throws(() => probe.resolve('ai'), { code: 'MODULE_NOT_FOUND' });
    const code = `const {loadAdapters}=await import(${JSON.stringify(pathToFileURL(path.join(isolated, 'src/registry.mjs')).href)}); console.log(JSON.stringify((await loadAdapters()).map(a=>a.IMPORT_ROOTS)));`;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: isolated, env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/p58-home' }, encoding: 'utf8', timeout: 8000,
    });
    assert.ok(JSON.parse(output).some(roots => roots.includes('ai')));
  }],
  ['P58_C1_NATIVE_IDENTITY', async () => {
    const nativeAdapter = await adapter();
    const catalog = await registry.discover(path.join(fixture, 'identity-project'), [nativeAdapter]);
    assert.deepEqual([...catalog.keys()], ['agents.aAgent', 'agents.bDistinct']);
    assert.strictEqual(catalog.get('agents.aAgent').agent, weatherAgent);
    assert.ok(catalog.get('agents.bDistinct').agent instanceof ToolLoopAgent);
    assert.notStrictEqual(catalog.get('agents.aAgent').agent, catalog.get('agents.bDistinct').agent);
  }],
  ['P58_C1_NO_TARGET_DISCOVERY', () => withChild(async instance => {
    await selected(instance);
    const input = 'P58 no-target discovery';
    successful(await run(instance, input)); historyEvidence(instance.events, input, []); toolEvidence(instance.events, input);
  })],
  ['P58_C2_IMMEDIATE_ITERATOR_STATE', async () => {
    const nativeAdapter = await adapter();
    installModel({ observe: () => {} });
    const history = Object.freeze([Object.freeze({ role: 'user', content: 'remember:DIRECT' }), Object.freeze({ role: 'assistant', content: 'ack DIRECT' })]);
    const dataDir = mkdtempSync('/tmp/p58-direct-');
    const state = Object.freeze({ history, runId: 'direct', entryId, threadId: 'direct-thread', resume: null,
      traceparent: '', contentLane: true, dataDir, get previous() { throw new Error('previous must not be read'); } });
    const iterator = nativeAdapter.run(weatherAgent, 'P58 direct recall', state);
    assert.equal(typeof iterator?.then, 'undefined'); assert.equal(typeof iterator?.next, 'function');
    assert.strictEqual(iterator[Symbol.asyncIterator](), iterator);
    const frames = [];
    try { for await (const frame of iterator) frames.push(frame); } finally { await iterator.return(); }
    assert.equal(frames.filter(frame => frame.kind === 'final').length, 1);
    assert.match(frames.at(-1).output, /recall=DIRECT/);
    assert.equal(frames.some(frame => Object.hasOwn(frame, 'save')), false);
    assert.deepEqual(readdirSync(dataDir), []); assert.equal(history.length, 2);
  }],
  ['P58_C2_REPLAY_RESTART', async () => {
    let instance = await child();
    const marker = 'A-' + randomUUID(), firstInput = 'P58 remember:' + marker;
    try {
      await selected(instance);
      const first = successful(await run(instance, firstInput));
      const history = [{ role: 'user', content: firstInput }, { role: 'assistant', content: first }];
      const data = instance.data, oldPid = instance.processChild.pid;
      await instance.stop(); instance = await child(data); assert.notEqual(instance.processChild.pid, oldPid);
      await selected(instance);
      for (const input of ['P58 recall second', 'P58 recall third']) {
        const output = successful(await run(instance, input, { history }));
        assert.ok(output.includes('recall=' + marker)); historyEvidence(instance.events, input, history);
        history.push({ role: 'user', content: input }, { role: 'assistant', content: output });
      }
    } finally { await instance.stop(); }
  }],
  ['P58_C2_EMPTY_OTHER_THREAD', () => withChild(async instance => {
    await selected(instance);
    const marker = 'A-' + randomUUID();
    successful(await run(instance, 'P58 remember:' + marker));
    const emptyInput = 'P58 empty recall';
    const empty = successful(await run(instance, emptyInput));
    assert.ok(empty.includes('recall=none')); assert.ok(!empty.includes(marker)); historyEvidence(instance.events, emptyInput, []);
    const otherInput = 'P58 remember:B-' + randomUUID();
    const other = successful(await run(instance, otherInput, { threadId: 'thread-b' }));
    const history = [{ role: 'user', content: otherInput }, { role: 'assistant', content: other }];
    const recallInput = 'P58 other recall';
    const recall = successful(await run(instance, recallInput, { threadId: 'thread-b', history }));
    assert.ok(recall.includes('recall=' + otherInput.split('remember:')[1])); assert.ok(!recall.includes(marker));
    historyEvidence(instance.events, recallInput, history);
    for (const event of instance.events.filter(event => event.current === recallInput)) assert.ok(!JSON.stringify(event).includes(marker));
  })],
  ['P58_C3_SSE_GATE_NATIVE_TOOLS', () => withChild(async instance => {
    await selected(instance);
    const id = randomUUID(), input = 'P58:gate:' + id; let released = false;
    const frames = await run(instance, input, { onFrame: frame => {
      if (frame.event === 'message' && !released) {
        assert.equal(instance.events.some(event => event.current === input && event.kind === 'model-terminal'), false);
        assert.equal(frame.payload.text, 'P58 ');
        released = true; instance.processChild.send({ channel: 'p58-release', id });
      }
    } });
    assert.ok(released, 'First wire text must release model terminal gate'); successful(frames);
    await waitUntil(() => instance.events.some(event => event.current === input && event.kind === 'model-terminal'), 'Missing model terminal observation');
    toolEvidence(instance.events, input); historyEvidence(instance.events, input, []);
    log('P58_GATE', { firstWireReleasedModelTerminal: true });
  })],
  ['P58_C3_CONTENT_LANE_FALSE', () => withChild(async instance => {
    await selected(instance);
    const input = 'P58 hidden text'; const frames = await run(instance, input, { contentLane: false });
    const text = successful(frames, false); assert.match(text, /^P58 weather /);
    assert.deepEqual(frames.map(frame => frame.event), ['final'], 'No text smuggling through update/custom');
    toolEvidence(instance.events, input);
  })],
  ['P58_C3_PROVIDER_FAILURE_NO_FINAL', () => withChild(async instance => {
    await selected(instance);
    for (const input of ['P58:error', 'P58:abort']) {
      const frames = await run(instance, input);
      assert.equal(frames.at(-1).event, 'error'); assert.equal(frames.some(frame => frame.event === 'final'), false);
      assert.equal(frames.at(-1).payload.code, 'adapter_failed');
      assert.equal(JSON.stringify(frames).includes('p58-private-provider-detail'), false);
      assert.ok(instance.events.some(event => event.current === input && event.kind === 'provider-failure'));
    }
  })],
  ['P58_C3_FAILED_FINISH_NO_FINAL', () => withChild(async instance => {
    await selected(instance);
    for (const reason of ['length', 'content-filter', 'error']) {
      const input = 'P58:step-' + reason;
      const observed = await native(input);
      assert.equal(observed.thrown, undefined);
      assert.equal(observed.text.status, 'fulfilled');
      assert.equal(observed.text.value, '');
      assert.equal(observed.events.filter(event => event.kind === 'prompt').length, 1);
      assert.equal(observed.parts.filter(part => part.type === 'start-step').length, 1);
      assert.equal(observed.parts.filter(part => part.type === 'tool-call').length, 1);
      assert.equal(observed.parts.filter(part => part.type === 'tool-result').length, 0);
      assert.deepEqual(observed.parts.filter(part => part.type === 'finish-step').map(part => part.finishReason), [reason]);
      assert.deepEqual(observed.parts.filter(part => part.type === 'finish').map(part => part.finishReason), [reason]);
      const frames = await run(instance, input, { contentLane: false });
      assert.deepEqual(frames.map(frame => frame.event), ['error']);
      assert.equal(frames[0].payload.code, 'adapter_failed');
    }
  })],
  ['P58_C3_REASONING_FILE_NO_FINAL', () => withChild(async instance => {
    await selected(instance);
    const input = 'P58:reasoning-file';
    const observed = await native(input);
    assert.equal(observed.thrown, undefined);
    assert.equal(observed.text.status, 'fulfilled');
    assert.ok(observed.parts.some(part => part.type === 'reasoning-file'));
    assert.ok(observed.parts.some(part => part.type === 'finish' && part.finishReason === 'stop'));
    const frames = await run(instance, input, { contentLane: false });
    assert.deepEqual(frames.map(frame => frame.event), ['error']);
    assert.equal(frames[0].payload.code, 'adapter_failed');
  })],
];

const results = [];
try {
  assert.deepEqual(tests.map(([id]) => id), [...manifest.expectedBasePassIds, ...manifest.expectedRedIds]);
  for (const [id, execute] of tests) {
    try { await execute(); results.push({ id, status: 'PASS' }); }
    catch (error) { results.push({ id, status: 'FAIL', failureKind: error.code === 'ERR_ASSERTION' ? 'assertion' : 'error',
      name: error.name, message: String(error.message).slice(0, 600) }); }
    log('P58_TEST', results.at(-1));
  }
  const after = fingerprint(); log('P58_HASHES_AFTER', after); assert.deepEqual(after, before);
  const summary = { total: results.length, pass: results.filter(result => result.status === 'PASS').length,
    fail: results.filter(result => result.status === 'FAIL').length, errors: results.filter(result => result.failureKind === 'error').length,
    skip: 0, failedIds: results.filter(result => result.status === 'FAIL').map(result => result.id),
    manifestSha256: before['TEST-MANIFEST-r1.json'], fixtureBytesUnchanged: true };
  log('P58_RESULTS', summary); process.exitCode = summary.fail ? 1 : 0;
} finally { clearTimeout(watchdog); }
