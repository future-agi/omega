import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sdk, scriptedModel, promptText } from './native-model.mjs';

process.env.MASTRA_TELEMETRY_DISABLED = 'true';
process.env.MASTRA_OFFLINE = 'true';
const project = process.env.MASTRA_PROOF_PROJECT;
const runtime = process.env.MASTRA_PROOF_RUNTIME;
let selected;
async function adapter(t) {
  if (selected === undefined) {
    const registry = await import(pathToFileURL(join(runtime, 'src/registry.mjs')).href);
    const adapters = await registry.loadAdapters();
    selected = adapters.find(item => item.IMPORT_ROOTS.includes('@mastra/core')) ?? null;
  }
  if (!selected && t) t.skip('Mastra adapter absent; installed-feature test is the explicit RED');
  return selected;
}
const state = overrides => ({ runId: 'unit-run', entryId: 'unit.agent', threadId: 'unit-thread',
  previous: null, history: [], resume: null, traceparent: '', contentLane: true,
  dataDir: process.env.MASTRA_PROOF_DATA, ...overrides });
const view = exports => Object.freeze({ ...exports, __name__: 'src.unit',
  __file__: join(project, 'src/mastra/agents/weather-agent.ts') });
function frozen(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
}
async function collect(iter) {
  assert.equal(typeof iter?.then, 'undefined', 'run must not return Promise<iterator>');
  assert.equal(typeof iter?.[Symbol.asyncIterator], 'function');
  const frames = [];
  for await (const frame of iter) frames.push(frame);
  return frames;
}
function final(frames) {
  const terminals = frames.filter(frame => ['final', 'error', 'interrupt'].includes(frame.kind));
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].kind, 'final');
  assert.equal(frames.at(-1), terminals[0]);
  assert.ok(!Object.hasOwn(terminals[0], 'save'), 'Replay must not claim a second saved history');
  return terminals[0].output;
}
function filtered(frames) {
  for (const frame of frames.filter(item => item.kind === 'update')) {
    assert.ok(frame.data && typeof frame.data === 'object' && !Array.isArray(frame.data));
    assert.ok(Object.keys(frame.data).every(key => ['type', 'event', 'toolName', 'toolCallId', 'id'].includes(key)),
      'Only event type/tool name/id may leave SDK update payloads');
    assert.ok(Object.values(frame.data).every(value => typeof value === 'string'));
  }
  assert.ok(!/PRIVATE_REASONING_SENTINEL|PRIVATE_LOCATION_SENTINEL|temperatureCelsius|PRIVATE_PROVIDER_ERROR_SENTINEL/.test(JSON.stringify(frames)));
}
async function nativeAgent(options = {}) {
  const { Agent, createMockModel } = await sdk(project);
  const observed = [], streams = [];
  const model = scriptedModel(createMockModel, { ...options, observe: event => {
    observed.push(event); options.observe?.(event);
  } });
  const agent = new Agent({ id: 'unit-agent', name: 'Unit Agent', instructions: 'Follow user instructions.', model,
    ...(options.tools ? { tools: options.tools } : {}) });
  const original = agent.stream;
  agent.stream = async function (messages, callOptions) {
    // Delegates to native stream. No synthesized Agent events or replacement loop.
    const output = await original.call(this, messages, { ...callOptions, model,
      ...(options.onFinish ? { onFinish: options.onFinish } : {}) });
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(output), 'fullStream');
    assert.equal(typeof descriptor?.get, 'function');
    const observation = { output, gets: 0, readers: 0, cancellations: 0, releases: 0, streams: [] };
    Object.defineProperty(output, 'fullStream', { configurable: true, get() {
      observation.gets++;
      const stream = descriptor.get.call(this);
      observation.streams.push(stream);
      const getReader = stream.getReader.bind(stream);
      stream.getReader = (...args) => {
        observation.readers++;
        const reader = getReader(...args);
        const cancel = reader.cancel.bind(reader), release = reader.releaseLock.bind(reader);
        reader.cancel = (...values) => { observation.cancellations++; return cancel(...values); };
        reader.releaseLock = () => { observation.releases++; return release(); };
        return reader;
      };
      const iterator = stream[Symbol.asyncIterator].bind(stream);
      stream[Symbol.asyncIterator] = (...args) => {
        observation.readers++;
        const iter = iterator(...args), close = iter.return.bind(iter);
        iter.return = (...values) => { observation.cancellations++; return close(...values); };
        return iter;
      };
      return stream;
    } });
    streams.push(observation);
    return output;
  };
  return { agent, observed, streams };
}
const caseOptions = { timeout: 20000, concurrency: false };

test('mastra installed-feature assertion', caseOptions, async () => {
  assert.ok(await adapter(), 'Missing product feature: installed Mastra adapter');
});
test('mastra metadata imports without optional SDK', caseOptions, async t => {
  const a = await adapter(t); if (!a) return;
  const require = createRequire(join(runtime, 'package.json'));
  assert.throws(() => require.resolve('@mastra/core/package.json'), { code: 'MODULE_NOT_FOUND' });
  assert.equal(typeof a.ADAPTER_ID, 'string');
  assert.ok(a.IMPORT_ROOTS.includes('@mastra/core'));
  assert.equal(typeof a.run, 'function');
});
test('mastra project-local ESM identity aliases subtypes and lookalike rejection', caseOptions, async t => {
  const a = await adapter(t); if (!a) return;
  const { Agent, createMockModel } = await sdk(project);
  let calls = 0;
  const model = scriptedModel(createMockModel, { observe() { calls++; } });
  class ChildAgent extends Agent {}
  const native = new Agent({ id: 'identity', name: 'Identity', instructions: 'Test', model });
  const child = new ChildAgent({ id: 'subtype', name: 'Subtype', instructions: 'Test', model });
  const lookalike = { id: 'fake', name: 'Agent', stream() { throw new Error('Must not execute'); } };
  native.getMemory = () => { throw new Error('Discovery must not probe memory'); };
  const found = await a.find(view({ zAlias: native, aAlias: native, subtype: child, lookalike, _private: native }));
  assert.deepEqual(found.map(item => item.entry.id).sort(), ['src.unit.aAlias', 'src.unit.subtype']);
  assert.equal(found.find(item => item.entry.id.endsWith('.aAlias')).agent, native);
  assert.equal(found.find(item => item.entry.id.endsWith('.subtype')).agent, child);
  for (const { entry } of found) {
    assert.equal(entry.state, 'replay'); assert.equal(entry.interrupts, false);
    assert.deepEqual(entry.requiredEnv, []);
    assert.deepEqual([...entry.streams].sort(), ['message', 'update']);
  }
  assert.equal(calls, 0, 'Discovery must not perform inference');
});
test('mastra caller history current finite JSON input and ThreadState nonmutation', caseOptions, async t => {
  const a = await adapter(t); if (!a) return;
  const n = await nativeAgent();
  const history = [{ role: 'user', content: { marker: 'prior-user' } }, { role: 'assistant', content: 'prior-answer' }];
  const s = frozen(state({ history, previous: { notHistory: true } }));
  const input = frozen({ marker: 'current-user', finite: 21 });
  const before = JSON.stringify({ s, input });
  final(await collect(a.run(n.agent, input, s)));
  const prompt = n.observed[0].prompt.filter(message => message.role !== 'system');
  assert.deepEqual(prompt.map(message => message.role), ['user', 'assistant', 'user']);
  assert.equal(promptText(prompt), `${JSON.stringify(history[0].content)}\nprior-answer\n${JSON.stringify(input)}`);
  assert.equal(JSON.stringify({ s, input }), before);
});
test('mastra native stream consumed once with terminal native text and no duplication', caseOptions, async t => {
  const a = await adapter(t); if (!a) return;
  const n = await nativeAgent({ text: 'A streamed native answer.' });
  const frames = await collect(a.run(n.agent, 'question', state()));
  const output = final(frames);
  assert.equal(n.streams.length, 1);
  assert.equal(n.streams[0].gets, 1);
  assert.equal(output, await n.streams[0].output.text);
  assert.equal(frames.filter(frame => frame.kind === 'message').map(frame => frame.text).join(''), output);
  assert.ok(frames.filter(frame => frame.kind === 'message').length >= 2);
  assert.ok(n.streams[0].streams.every(stream => !stream.locked));
});
test('mastra contentLane off filters reasoning tool arguments and results', caseOptions, async t => {
  const a = await adapter(t); if (!a) return;
  const { weatherTool } = await import(pathToFileURL(join(project, 'src/mastra/tools/weather-tool.ts')).href);
  const n = await nativeAgent({ mode: 'tool', tools: { weatherTool } });
  const frames = await collect(a.run(n.agent, 'Use weather tool', state({ contentLane: false })));
  final(frames); filtered(frames);
  assert.equal(frames.filter(frame => frame.kind === 'message').length, 0);
  assert.ok(frames.some(frame => frame.kind === 'update'));
  assert.ok(n.observed.some(event => event.genuineToolResult));
});
for (const mode of ['error', 'finish-error', 'no-finish']) {
  test(`mastra ${mode} after native text never produces successful final`, caseOptions, async t => {
    const a = await adapter(t); if (!a) return;
    const n = await nativeAgent({ mode });
    const frames = []; let rejected = false;
    try { for await (const frame of a.run(n.agent, 'question', state())) frames.push(frame); }
    catch (error) {
      assert.doesNotMatch(String(error), /private member|class did not declare/);
      rejected = true;
    }
    assert.ok(n.observed.length > 0, 'The scripted native model must execute');
    assert.equal(n.streams[0]?.readers, 1, 'The actual native stream reader must be reached');
    assert.ok(frames.some(frame => frame.kind === 'message'), 'Native text must precede the tested failure');
    assert.equal(frames.filter(frame => frame.kind === 'final').length, 0);
    assert.ok(rejected || frames.some(frame => frame.kind === 'error'));
    filtered(frames);
  });
}
test('mastra late native onFinish failure never becomes successful final', caseOptions, async t => {
  const a = await adapter(t); if (!a) return;
  let called = false;
  const n = await nativeAgent({ onFinish() { called = true; throw new Error('PRIVATE_FINISH_FAILURE'); } });
  const frames = []; let rejected = false;
  try { for await (const frame of a.run(n.agent, 'question', state())) frames.push(frame); }
  catch { rejected = true; }
  assert.ok(called, 'Native onFinish must actually execute');
  assert.equal(frames.filter(frame => frame.kind === 'final').length, 0);
  assert.ok(rejected || frames.some(frame => frame.kind === 'error'));
});
test('mastra consumer closure detaches reader and cancels the provider', caseOptions, async t => {
  const a = await adapter(t); if (!a) return;
  let resume, providerCancels = 0;
  const gate = new Promise(resolve => { resume = resolve; });
  const n = await nativeAgent({ gate, onProviderCancel() { providerCancels++; } });
  const iter = a.run(n.agent, 'question', state());
  try {
    let sawText = false;
    for (let i = 0; i < 30; i++) {
      const step = await iter.next();
      if (step.value?.kind === 'message') { sawText = true; break; }
      assert.ok(!step.done, 'Expected partial native text before closing consumer');
    }
    assert.ok(sawText);
    assert.equal((await iter.return()).done, true);
    const observation = n.streams[0];
    assert.equal(observation.gets, 1);
    assert.ok(observation.cancellations >= 1, 'Subscription must be cancelled/detached, not just abandoned');
    assert.ok(observation.streams.every(stream => !stream.locked));
    assert.ok(providerCancels >= 1, 'Consumer closure must abort the provider, not only detach the reader');
  } finally { resume(); }
  await n.streams[0].output.consumeStream();
  assert.ok(providerCancels >= 1);
});
