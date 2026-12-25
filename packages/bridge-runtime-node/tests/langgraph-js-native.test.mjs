import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { deserialize } from 'node:v8';
import { api, digest, events, fixtureRoot, put, request, run, startRuntime, workspace } from './helpers.mjs';

const sdkProject = process.env.ROW13_SDK_PROJECT ?? join(fixtureRoot, 'langgraph-js/new-langgraphjs-project');
const options = { timeout: 25_000, skip: !existsSync(join(sdkProject, 'node_modules/@langchain/langgraph')) &&
  'Set ROW13_SDK_PROJECT to a project with @langchain/langgraph and @langchain/core installed.' };
const target = ['--langgraph', 'agent', './src/agent.mjs', 'graph'];

async function fixture(t, selected = true) {
  const projectRoot = await workspace(t);
  const scope = join(projectRoot, 'node_modules/@langchain');
  await mkdir(scope, { recursive: true });
  for (const name of ['langgraph', 'core']) {
    await symlink(realpathSync(join(sdkProject, 'node_modules/@langchain', name)), join(scope, name), 'dir');
  }
  await put(projectRoot, 'package.json', '{"type":"module"}');
  if (selected) await put(projectRoot, 'langgraph.json', '{"graphs":{"agent":"./src/agent.mjs:graph"}}');
  await put(projectRoot, 'src/agent.mjs', `
    import { existsSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    import { Annotation, END, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
    import { AIMessageChunk } from '@langchain/core/messages';
    class Coordinates {
      toJSON() { return { x: 1, y: 2 }; }
      toDict() { return { x: 1, y: 2 }; }
    }
    const State = Annotation.Root({
      ...MessagesAnnotation.spec,
      label: Annotation(),
      omitReply: Annotation(),
      prepared: Annotation(),
      result: Annotation(),
    });
    export const graph = new StateGraph(State)
      .addNode('prepare', state => ({ prepared: { label: state.label ?? 'chat', count: state.messages.length } }))
      .addNode('answer', async state => {
        if (state.label === 'throw') throw new Error('private diagnostic');
        if (state.label === 'hold') {
          for (let i = 0; i < 500 && !existsSync('release'); i++) await delay(10);
          if (!existsSync('release')) throw new Error('Release file missing');
        }
        return {
          result: state.label === 'coordinates' ? new Coordinates() : state.prepared.label + ':' + state.prepared.count,
          ...(state.omitReply ? {} : { messages: [new AIMessageChunk('Reply to ' + state.messages.at(-1).content)] }),
        };
      })
      .addEdge(START, 'prepare').addEdge('prepare', 'answer').addEdge('answer', END).compile();
  `);
  return projectRoot;
}

const input = (content, extra = {}) => ({ messages: [{ role: 'user', content }], ...extra });
const messages = output => output.messages.map(({ type, content }) => [type, content]);
function final(frames) {
  assert.equal(frames.at(-1)?.kind, 'final', JSON.stringify(frames));
  return frames.at(-1).payload.output;
}

const statePath = (runtime, scope, id) => join(runtime.dataRoot, 'adapters', digest('agent'), scope, digest(id));

test('selected graph returns both nodes’ channel values and wire messages for object input', options, async t => {
  const runtime = await startRuntime(t, { projectRoot: await fixture(t), target });
  const response = await runtime.http(`${api}/describe`);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).entries, [{
    id: 'agent', label: 'graph', framework: '@langchain/langgraph', state: 'native', streams: ['message'],
    interrupts: false, requiredEnv: [], inputSchema: { type: ['object', 'string'] },
  }]);
  const frames = await run(runtime, request({ input: input('hello', { label: 'object' }) }));
  const output = final(frames);
  assert.deepEqual(output.prepared, { label: 'object', count: 1 });
  assert.equal(output.result, 'object:1');
  assert.deepEqual(messages(output), [['human', 'hello'], ['ai', 'Reply to hello']]);
  assert.equal(output.messages[0].data, undefined);
  assert.ok(frames.some(frame => frame.kind === 'message' && frame.payload.text === 'Reply to hello'));
});

test('stateless graph output uses JSON serialization for a channel with toDict', options, async t => {
  const runtime = await startRuntime(t, { projectRoot: await fixture(t), target });
  const output = final(await run(runtime, request({ threadId: null, input: input('hello', { label: 'coordinates' }) })));
  assert.deepEqual(output.result, { x: 1, y: 2 });
  assert.deepEqual(messages(output), [['human', 'hello'], ['ai', 'Reply to hello']]);
});

test('a thread restores checkpointed messages across child processes', options, async t => {
  const projectRoot = await fixture(t);
  const first = await startRuntime(t, { projectRoot, target });
  const firstOutput = final(await run(first, request({ input: input('one') })));
  assert.deepEqual(messages(firstOutput), [['human', 'one'], ['ai', 'Reply to one']]);
  assert.deepEqual(await run(first, request({ runId: 'failed-turn', input: input('discarded', { label: 'throw' }) })), [
    { kind: 'error', payload: { code: 'adapter_failed', message: 'Agent execution failed: Error (src/agent.mjs:20)' } },
  ]);
  await first.close();

  const second = await startRuntime(t, { projectRoot, target, env: { OMEGA_BRIDGE_DATA: first.dataRoot } });
  const secondOutput = final(await run(second, request({ runId: 'run-two', input: input('two'), contentLane: false })));
  assert.deepEqual(messages(secondOutput), [['human', 'one'], ['ai', 'Reply to one'], ['human', 'two'], ['ai', 'Reply to two']]);
  assert.equal(secondOutput.result, 'chat:3');
  const directory = statePath(first, 'threads', 'thread-one');
  assert.deepEqual(await readdir(directory), ['checkpoint.v1.bin']);
  const file = join(directory, 'checkpoint.v1.bin');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const snapshot = deserialize(await readFile(file));
  assert.equal(Object.keys(snapshot.storage['thread-one']['']).length, 1);
});

test('stateless selected runs do not store a checkpoint and accept graphs without an AI reply', options, async t => {
  const runtime = await startRuntime(t, { projectRoot: await fixture(t), target });
  for (const turn of ['one', 'two']) {
    const runId = `stateless-${turn}`;
    const frames = await run(runtime, request({ runId, threadId: null, input: input(turn, { omitReply: true }) }));
    assert.equal(frames.length, 1);
    const output = final(frames);
    assert.deepEqual(messages(output), [['human', turn]]);
    assert.equal(output.result, 'chat:1');
    assert.deepEqual(await readdir(statePath(runtime, 'runs', runId)), []);
  }
  assert.equal(existsSync(join(runtime.dataRoot, 'adapters', digest('agent'), 'threads')), false);
});

test('a selected graph wraps chat input as a human message and honors the content lane', options, async t => {
  const runtime = await startRuntime(t, { projectRoot: await fixture(t), target });
  const frames = await run(runtime, request({ threadId: null, input: 'chat input', contentLane: false }));
  assert.equal(frames.length, 1);
  assert.deepEqual(messages(final(frames)), [['human', 'chat input'], ['ai', 'Reply to chat input']]);
});

test('a selected graph refuses unsupported input with a remedy', options, async t => {
  const runtime = await startRuntime(t, { projectRoot: await fixture(t), target });
  for (const unsupported of [null, false, 42, []]) {
    const frames = await run(runtime, request({ threadId: null, input: unsupported }));
    assert.deepEqual(frames, [{ kind: 'error', payload: { code: 'adapter_failed',
      message: 'LangGraph input must be an object or a string. Send a JSON object of channel values or a chat string.' } }]);
  }
});

test('a selected graph admits only one checkpoint writer per thread', options, async t => {
  const projectRoot = await fixture(t);
  const runtime = await startRuntime(t, { projectRoot, target });
  const route = `${api}/runs`;
  const first = await runtime.http(route, { method: 'POST', body: request({ input: input('hold', { label: 'hold' }) }) });
  try {
    const concurrent = await runtime.http(route, { method: 'POST', body: request({ runId: 'concurrent' }) });
    assert.equal(concurrent.status, 409);
    assert.equal((await concurrent.json()).error, 'thread_busy');
  } finally {
    await put(projectRoot, 'release', '');
  }
  assert.equal(final(await Array.fromAsync(events(first))).result, 'hold:1');
});

test('native object discovery keeps chat replay and text output', options, async t => {
  const runtime = await startRuntime(t, { projectRoot: await fixture(t, false) });
  const { entries: [entry] } = await (await runtime.http(`${api}/describe`)).json();
  assert.equal(entry.state, 'replay');
  assert.deepEqual(entry.inputSchema, { type: 'string' });
  const frames = await run(runtime, request({ entryId: entry.id, input: 'discovered', history: [{ role: 'user', content: 'prior' }] }));
  assert.equal(final(frames), 'Reply to discovered');
});
