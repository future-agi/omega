import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sdk, scriptedModel } from './native-model.mjs';

const project = process.env.MASTRA_PROOF_PROJECT;
const runtime = process.env.MASTRA_PROOF_RUNTIME;
const caseOptions = { timeout: 20000, concurrency: false };
const maximumDeadlineMs = 300_000;
// Keep the test watchdog real while advancing only the run's timer clock.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = realSetTimeout(() => reject(new Error('Native abort fixture did not settle promptly')), 5000);
    })]);
  } finally { realClearTimeout(timer); }
}
const state = () => ({ entryId: 'abort.agent', history: [], resume: null, contentLane: true });
const ownSignal = options => options && Object.hasOwn(options, 'abortSignal') ? options.abortSignal : undefined;

async function fixture() {
  const { loadAdapters } = await import(pathToFileURL(join(runtime, 'src/registry.mjs')).href);
  const adapter = (await loadAdapters()).find(item => item.IMPORT_ROOTS.includes('@mastra/core'));
  assert.ok(adapter, 'The baseline already has the Mastra adapter');
  const { Agent, createMockModel } = await sdk(project);
  const { weatherTool } = await import(pathToFileURL(join(project, 'src/mastra/tools/weather-tool.ts')).href);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [], providerSignals = [], streamSignals = [], outputs = [];
  let providerAborts = 0;
  const text = 'Native abort control answer.';
  const model = scriptedModel(createMockModel, { mode: 'tool', text, gate, observe: event => calls.push(event) });
  const doStream = model.doStream;
  model.doStream = async function (options) {
    const signal = ownSignal(options);
    providerSignals.push(signal);
    // Observe the SDK's real provider signal, without replacing its stream or loop.
    if (signal) signal.addEventListener('abort', () => { providerAborts++; }, { once: true });
    return doStream.call(this, options);
  };
  const agent = new Agent({ id: 'abort-agent', name: 'Abort Agent', instructions: 'Use the weather tool.',
    model, tools: { weatherTool } });
  const stream = agent.stream;
  agent.stream = async function (messages, options) {
    streamSignals.push(ownSignal(options));
    const output = await stream.call(this, messages, { ...options, model });
    // Observe the native text rejection even when a consumer closes early.
    void output.text.catch(() => {});
    outputs.push(output);
    return output;
  };
  return { adapter, agent, calls, providerSignals, streamSignals, outputs, release, text,
    providerAborts: () => providerAborts };
}
async function pauseBeforeNextModelCall(iter, n) {
  for (let i = 0; i < 30; i++) {
    const step = await bounded(iter.next());
    assert.equal(step.done, false, 'Expected a native tool call before completion');
    const frame = step.value;
    if (frame.kind === 'update' && frame.data.type === 'tool-call') {
      assert.equal(n.calls.length, 1, 'The second model call must still be behind the gate');
      return;
    }
  }
  assert.fail('Native tool-call update was not reached');
}
function assertAborted(n) {
  assert.equal(n.streamSignals.length, 1);
  assert.equal(n.streamSignals[0]?.aborted, true, 'Abort must reach Agent.stream options');
  assert.equal(n.providerSignals[0]?.aborted, true, 'Abort must reach the stand-in model');
  assert.equal(n.providerAborts(), 1, 'The in-flight model must observe abort exactly once');
}
async function drain(n) {
  // An aborted SDK stream may reject; either outcome must settle before counting calls.
  await bounded(Promise.allSettled(n.outputs.map(output => output.consumeStream())));
}
async function cleanup(iter, n) {
  n.release();
  try { await bounded(iter.return()); } finally { await drain(n); }
}

test('mastra consumer closure aborts native work before another model call', caseOptions, async () => {
  const n = await fixture();
  const iter = n.adapter.run(n.agent, 'Check the weather', state());
  try {
    await pauseBeforeNextModelCall(iter, n);
    const callsAtCancel = n.calls.length;
    assert.equal((await bounded(iter.return())).done, true);
    n.release();
    await drain(n);
    assert.equal(n.calls.length, callsAtCancel, 'No further model calls are allowed after consumer cancellation');
    assertAborted(n);
  } finally { await cleanup(iter, n); }
});

test('mastra finite deadline aborts native work before another model call', caseOptions, async t => {
  const n = await fixture();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const iter = n.adapter.run(n.agent, 'Check the weather', state());
  try {
    await pauseBeforeNextModelCall(iter, n);
    const callsAtDeadline = n.calls.length;
    t.mock.timers.tick(maximumDeadlineMs);
    // Check before draining: a finally-only abort is not a run deadline.
    const abortedAtDeadline = n.streamSignals[0]?.aborted === true;
    t.mock.timers.reset();
    n.release();
    const frames = [];
    let rejected = false;
    try {
      await bounded((async () => { for await (const frame of iter) frames.push(frame); })());
    } catch { rejected = true; }
    await drain(n);
    assert.equal(n.calls.length, callsAtDeadline, 'No further model calls are allowed after the deadline');
    assert.equal(abortedAtDeadline, true, 'A finite deadline must abort before consumer cleanup');
    assertAborted(n);
    assert.equal(frames.some(frame => frame.kind === 'final'), false);
    assert.ok(rejected || frames.some(frame => frame.kind === 'error'), 'Deadline cannot complete successfully');
  } finally {
    t.mock.timers.reset();
    await cleanup(iter, n);
  }
});

test('mastra abort control completes normally with final native text', caseOptions, async () => {
  const n = await fixture();
  const iter = n.adapter.run(n.agent, 'Check the weather', state());
  try {
    n.release();
    const frames = [];
    await bounded((async () => { for await (const frame of iter) frames.push(frame); })());
    assert.equal(n.calls.length, 2, 'The control must actually execute the follow-up model call');
    assert.equal(n.calls[1].genuineToolResult, true);
    assert.deepEqual(frames.filter(frame => frame.kind === 'final'), [{ kind: 'final', output: n.text }]);
    assert.equal(frames.at(-1).kind, 'final');
    assert.equal(frames.filter(frame => frame.kind === 'message').map(frame => frame.text).join(''), n.text);
  } finally { await cleanup(iter, n); }
});
