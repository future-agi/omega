import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, realpath, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  adapter, agentModule, digest, entry, installation, project, put, request,
  requireRegistry, workspace,
} from './helpers.mjs';

const metadata = ({ id = "'synthetic'", roots = "['@bridge-fixture/native']", find = '() => []', run = 'async function* () {}' } = {}) =>
  `export const ADAPTER_ID = ${id};\nexport const IMPORT_ROOTS = ${roots};\nexport const find = ${find};\nexport const run = ${run};\n`;

const invalidJson = [
  ['undefined', () => undefined], ['nan', () => NaN], ['infinity', () => Infinity],
  ['negative-infinity', () => -Infinity], ['bigint', () => 1n],
  ['function', () => () => null], ['symbol', () => Symbol('synthetic')],
  ['cycle', () => { const value = {}; value.self = value; return value; }],
  ['sdk-object', () => new (class SyntheticSdkValue { value = 1; })()],
  ['date', () => new Date(0)], ['map', () => new Map([['value', 1]])],
];

// Individual tests stay collectable even when the entire product seam is absent.
test('registry exposes the frozen API without starting a runtime', async () => {
  await requireRegistry();
});

test('installed metadata loads without an optional project SDK and is ID-sorted', async t => {
  await requireRegistry();
  const { registry } = await installation(t, [metadata({ id: "'zeta'" }), metadata({ id: "'alpha'" })]);
  const adapters = await registry.loadAdapters();
  assert.deepEqual(adapters.map(item => item.ADAPTER_ID), ['alpha', 'zeta']);
  const synthetic = await installation(t);
  assert.deepEqual((await synthetic.registry.loadAdapters()).map(item => item.ADAPTER_ID), ['synthetic-native']);
});

test('adapter enumeration ignores project shadows and environment-selected plugins', async t => {
  await requireRegistry();
  const { registry } = await installation(t);
  const root = await project(t, {
    'src/adapters/shadow.mjs': "throw new Error('fixture-private-detail');",
    'adapters/shadow.mjs': "throw new Error('fixture-private-detail');",
  });
  const originalCwd = process.cwd();
  const names = ['OMEGA_BRIDGE_ADAPTER_PATH', 'OMEGA_BRIDGE_ADAPTERS', 'OMEGA_ADAPTER_PATH'];
  const saved = names.map(name => process.env[name]);
  try {
    process.chdir(root);
    for (const name of names) process.env[name] = join(root, 'src/adapters/shadow.mjs');
    assert.deepEqual((await registry.loadAdapters()).map(item => item.ADAPTER_ID), ['synthetic-native']);
  } finally {
    process.chdir(originalCwd);
    names.forEach((name, index) => saved[index] === undefined ? delete process.env[name] : process.env[name] = saved[index]);
  }
});

for (const [name, overrides] of [
  ['empty-id', { id: "''" }], ['blank-id', { id: "' '" }], ['nonstring-id', { id: '17' }],
  ['empty-roots', { roots: '[]' }], ['string-roots', { roots: "'@bridge-fixture/native'" }],
  ['nonstring-root', { roots: '[17]' }], ['relative-root', { roots: "['./plugin']" }],
  ['remote-root', { roots: "['https://invalid.example/plugin']" }],
  ['missing-find', { find: 'null' }], ['missing-run', { run: 'null' }],
]) {
  test(`installed adapter rejects invalid metadata: ${name}`, async t => {
    await requireRegistry();
    const { registry } = await installation(t, [metadata(overrides)]);
    await assert.rejects(async () => registry.loadAdapters());
  });
}

test('duplicate installed adapter IDs fail closed', async t => {
  await requireRegistry();
  const { registry } = await installation(t, [metadata(), metadata()]);
  await assert.rejects(async () => registry.loadAdapters());
});

test('discovery selects static imports and export-from in supported native module formats', async t => {
  const { discover } = await requireRegistry();
  const root = await project(t, {
    'a.js': agentModule,
    'nested/b.mjs': "export { NativeAgent } from '@bridge-fixture/native';",
    'c.ts': "import { NativeAgent } from '@bridge-fixture/native/subpath'; export const agent: NativeAgent = new NativeAgent();",
    'd.mts': "import { NativeAgent } from '@bridge-fixture/native'; export const agent: NativeAgent = new NativeAgent();",
  });
  const seen = [];
  const catalog = await discover(root, [adapter({ find(module) { seen.push(module.__name__); return []; } })]);
  assert.ok(catalog instanceof Map);
  assert.deepEqual(seen, ['a', 'c', 'd', 'nested.b']);
});

test('discovery ignores comments, strings, dynamic imports and static require triggers', async t => {
  const { discover } = await requireRegistry();
  const root = await project(t, {
    'comments.mjs': "// import '@bridge-fixture/native';\n/* export * from '@bridge-fixture/native'; */\nthrow new Error('fixture-private-detail');",
    'strings.mjs': "const a = \"import '@bridge-fixture/native';\"; const b = `export * from '@bridge-fixture/native';`; throw new Error('fixture-private-detail');",
    'dynamic.mjs': "const load = () => import('@bridge-fixture/native'); throw new Error('fixture-private-detail');",
    'require.cjs': "const load = () => require('@bridge-fixture/native'); throw new Error('fixture-private-detail');",
    'require.cts': "const load = () => require('@bridge-fixture/native'); throw new Error('fixture-private-detail');",
    'unrelated.mjs': "import 'node:path'; throw new Error('fixture-private-detail');",
  });
  let calls = 0;
  const catalog = await discover(root, [adapter({ find() { calls++; return []; } })]);
  assert.equal(catalog.size, 0);
  assert.equal(calls, 0);
});

test('discovery excludes hidden, dependency, build, test and symlink paths', async t => {
  const { discover } = await requireRegistry();
  const poison = "import '@bridge-fixture/native'; throw new Error('fixture-private-detail');";
  const excluded = ['.hidden/agent.mjs', '.agent.mjs', 'node_modules/poison.mjs', 'tests/agent.mjs',
    'test/agent.mjs', 'spec/agent.mjs', 'build/agent.mjs', 'dist/agent.mjs', 'agent.test.mjs', 'agent.spec.ts'];
  const root = await project(t, Object.fromEntries(excluded.map(name => [name, poison])));
  const outside = join(await workspace(t), 'outside');
  await put(outside, 'agent.mjs', poison);
  await symlink(join(outside, 'agent.mjs'), join(root, 'link.mjs'));
  await symlink(outside, join(root, 'linked-directory'));
  assert.equal((await discover(root, [adapter()])).size, 0);
});

test('module namespace is frozen, canonical, public-only and preserves native identity', async t => {
  const { discover } = await requireRegistry();
  const root = await project(t, { 'nested/agent.mjs': `${agentModule}export const _private = agent;` });
  let seen;
  const catalog = await discover(root, [adapter({ async find(module) {
    seen = module;
    assert.ok(Object.isFrozen(module));
    assert.equal(module.__name__, 'nested.agent');
    assert.equal(module.__file__, await realpath(join(root, 'nested/agent.mjs')));
    assert.ok(!Object.hasOwn(module, '_private'));
    assert.throws(() => { module.agent = null; }, TypeError);
    return [{ agent: module.agent, entry: entry({ id: `${module.__name__}.agent` }) }];
  } })]);
  const native = await import(pathToFileURL(join(root, 'nested/agent.mjs')).href);
  assert.equal(seen.agent, native.agent);
  assert.equal(catalog.get('nested.agent.agent').agent, native.agent);
});

test('async find uses native identity, chooses the smallest public alias and never instantiates', async t => {
  await requireRegistry();
  const { registry } = await installation(t);
  const root = await project(t, { 'agent.mjs': `
    import { NativeAgent, notAnAgent } from '@bridge-fixture/native';
    export const zeta = new NativeAgent();
    export const alpha = zeta;
    export const _hidden = new NativeAgent();
    export const lookalike = notAnAgent;
    export const callable = () => new NativeAgent();
    export { NativeAgent };
  ` });
  const adapters = await registry.loadAdapters();
  const first = await registry.discover(root, adapters);
  const second = await registry.discover(root, adapters);
  assert.deepEqual([...first.keys()], ['agent.alpha']);
  assert.equal(first.get('agent.alpha').agent, second.get('agent.alpha').agent);
  const sdk = await import(pathToFileURL(join(root, 'node_modules/@bridge-fixture/native/index.mjs')).href);
  assert.equal(sdk.constructions, 2, 'Only the two explicit project constructors may run');
});

test('matching adapters execute in ID order and a selected module imports only once', async t => {
  const { discover } = await requireRegistry();
  const root = await project(t, { 'agent.mjs': agentModule });
  const calls = [];
  const agents = [];
  const make = id => adapter({ ADAPTER_ID: id, find(module) { calls.push(id); agents.push(module.agent); return []; } });
  await discover(root, [make('zeta'), make('alpha')]);
  assert.deepEqual(calls, ['alpha', 'zeta']);
  assert.equal(agents[0], agents[1]);
  const sdk = await import(pathToFileURL(join(root, 'node_modules/@bridge-fixture/native/index.mjs')).href);
  assert.equal(sdk.constructions, 1);
});

for (const [name, find] of [
  ['nonarray-result', () => ({})],
  ['invalid-entry', module => [{ agent: module.agent, entry: entry({ id: 'invalid/id' }) }]],
  ['copied-agent', module => [{ agent: { ...module.agent }, entry: entry({ id: `${module.__name__}.agent` }) }]],
  ['private-export', module => [{ agent: module.agent, entry: entry({ id: `${module.__name__}._private` }) }]],
  ['wrong-module-id', module => [{ agent: module.agent, entry: entry({ id: 'different.agent' }) }]],
  ['extra-found-field', module => [{ agent: module.agent, entry: entry({ id: `${module.__name__}.agent` }), extra: true }]],
  ['duplicate-entry-id', module => Array.from({ length: 2 }, () => ({ agent: module.agent, entry: entry({ id: `${module.__name__}.agent` }) }))],
  ['find-throws', () => { throw new Error('fixture-private-detail'); }],
  ['find-rejects', async () => { throw new Error('fixture-private-detail'); }],
]) {
  test(`discovery rejects the whole catalog: ${name}`, async t => {
    const { discover } = await requireRegistry();
    const root = await project(t, { 'agent.mjs': `${agentModule}export const _private = agent;` });
    await assert.rejects(async () => discover(root, [adapter({ find })]));
  });
}

test('a selected module import failure is not an empty successful catalog', async t => {
  const { discover } = await requireRegistry();
  const root = await project(t, { 'agent.mjs': "import '@bridge-fixture/native'; throw new Error('fixture-private-detail');" });
  await assert.rejects(async () => discover(root, [adapter()]));
});

for (const count of [64, 65]) {
  test(`catalog entry limit: ${count}`, async t => {
    const { discover } = await requireRegistry();
    const root = await project(t, { 'many.mjs': `import { NativeAgent } from '@bridge-fixture/native';\n${
      Array.from({ length: count }, (_, index) => `export const a${index} = new NativeAgent();`).join('\n')}` });
    const candidate = adapter({ find: module => Object.keys(module).filter(name => !name.startsWith('_')).map(name => ({
      agent: module[name], entry: entry({ id: `${module.__name__}.${name}` }),
    })) });
    if (count === 64) assert.equal((await discover(root, [candidate])).size, 64);
    else await assert.rejects(async () => discover(root, [candidate]));
  });
}

test('unrepresentable module IDs are not truncated or rewritten into usable entries', async t => {
  const { discover } = await requireRegistry();
  const root = await project(t, { [`${'a'.repeat(65)}.mjs`]: agentModule, 'has space/agent.mjs': agentModule });
  let catalog;
  try { catalog = await discover(root, [adapter()]); }
  catch { return; } // Skipping invalid paths or failing closed is safe; manufacturing IDs is not.
  assert.equal(catalog.size, 0);
});

test('entry metadata preserves exact required and optional names and absent optional metadata', async () => {
  const { validateEntry } = await requireRegistry();
  const oldPeer = entry({ requiredEnv: ['MODEL_NAME', '_LOCAL', 'a0'] });
  const modern = entry({ requiredEnv: ['MODEL_NAME'], optionalEnv: ['OPTIONAL_MODEL_NAME', '_OPTIONAL', 'a0'], inputSchema: {}, graph: {} });
  const snapshot = structuredClone(modern);
  assert.doesNotThrow(() => validateEntry(oldPeer));
  assert.doesNotThrow(() => validateEntry(modern));
  assert.deepEqual(modern, snapshot);
  assert.ok(!Object.hasOwn(oldPeer, 'optionalEnv'));
  assert.doesNotThrow(() => validateEntry(entry({ id: 'a'.repeat(64) })));
});

for (const field of ['requiredEnv', 'optionalEnv']) {
  for (const [name, value] of [
    ['not-array', 'MODEL_NAME'], ['empty-name', ['']], ['leading-digit', ['1MODEL']],
    ['punctuation', ['MODEL-NAME']], ['value-instead-of-name', ['MODEL=value']],
    ['too-long', ['A'.repeat(129)]], ['nonstring', [1]],
  ]) {
    test(`${field} rejects ${name}`, async () => {
      const { validateEntry } = await requireRegistry();
      assert.throws(() => validateEntry(entry({ [field]: value })));
    });
  }
}

for (const name of ['FI_MODEL', 'fi_model', 'OMEGA_MODEL', 'oMeGa_model', 'PYTHONPATH', 'PythonCustom']) {
  test(`optionalEnv rejects reserved name ${name}`, async () => {
    const { validateEntry } = await requireRegistry();
    assert.throws(() => validateEntry(entry({ optionalEnv: [name] })));
  });
}

for (const [name, override] of [
  ['empty-id', { id: '' }], ['long-id', { id: 'a'.repeat(65) }], ['invalid-id', { id: '../agent' }],
  ['label', { label: ' ' }], ['framework', { framework: 1 }], ['state', { state: 'unknown' }],
  ['streams', { streams: ['final'] }], ['interrupts', { interrupts: 'true' }],
  ['schema', { inputSchema: [] }], ['graph', { graph: null }], ['load-error', { loadError: {} }],
]) {
  test(`entry rejects invalid ${name}`, async () => {
    const { validateEntry } = await requireRegistry();
    assert.throws(() => validateEntry(entry(override)));
  });
}

for (const [name, make] of invalidJson) {
  test(`metadata rejects non-JSON ${name}`, async () => {
    const { validateEntry } = await requireRegistry();
    assert.throws(() => validateEntry(entry({ inputSchema: { value: make() } })));
  });
  test(`frame rejects non-JSON ${name}`, async () => {
    const { validateFrame } = await requireRegistry();
    assert.throws(() => validateFrame({ kind: 'final', output: { value: make() } }));
  });
}

const validFrames = [
  { kind: 'message', text: 'hello' }, { kind: 'update', node: 'step.one', data: { ok: true } },
  { kind: 'custom', name: 'progress', data: [null, false, 3, 'text'] },
  { kind: 'interrupt', value: { question: 'continue' } },
  { kind: 'final', output: null, save: { cursor: 1 } },
  { kind: 'error', message: 'Safe error', code: null },
];
for (const frame of validFrames) {
  test(`validateFrame returns SSE kind and kind-free payload for ${frame.kind}`, async () => {
    const { validateFrame } = await requireRegistry();
    const { kind, ...payload } = frame;
    assert.deepEqual(validateFrame(frame), { kind, payload });
    assert.deepEqual(frame, { kind, ...payload });
  });
}

for (const [name, frame] of [
  ['unknown', { kind: 'cancelled' }], ['not-object', []], ['message-text', { kind: 'message', text: 1 }],
  ['update-node', { kind: 'update', node: '../bad', data: null }], ['update-data', { kind: 'update', node: 'a' }],
  ['custom-name', { kind: 'custom', name: ' ', data: null }], ['custom-long-name', { kind: 'custom', name: 'a'.repeat(121), data: null }],
  ['custom-data', { kind: 'custom', name: 'a' }], ['interrupt-value', { kind: 'interrupt' }],
  ['final-output', { kind: 'final' }], ['error-message', { kind: 'error', message: '', code: null }],
  ['error-multiline', { kind: 'error', message: 'line\nbreak', code: null }],
  ['error-long-message', { kind: 'error', message: 'a'.repeat(301), code: null }],
  ['error-code', { kind: 'error', message: 'Safe', code: 1 }],
]) {
  test(`validateFrame rejects ${name}`, async () => {
    const { validateFrame } = await requireRegistry();
    assert.throws(() => validateFrame(frame));
  });
}

test('thread state preserves all wire fields distinctly and adds only its private data directory', async t => {
  const { threadState } = await requireRegistry();
  const root = await workspace(t);
  const body = request({ entryId: 'entry.main', input: { inputOnly: true }, previous: { saved: true },
    history: [{ role: 'user', content: { replayed: true } }], resume: { answer: true }, contentLane: false });
  const state = threadState(body, root);
  const { input, ...wireState } = body;
  assert.deepEqual(state, { ...wireState,
    dataDir: join(root, 'adapters', digest(body.entryId), 'threads', digest(body.threadId)) });
  assert.ok(!('input' in state));
  assert.ok(!('token' in state));
  assert.deepEqual(state.previous, { saved: true });
  assert.deepEqual(state.history, [{ role: 'user', content: { replayed: true } }]);
  assert.deepEqual(state.resume, { answer: true });
  assert.equal((await stat(state.dataDir)).mode & 0o077, 0);
});

test('thread namespaces are stable, isolated, hashed and separated from threadless runs', async t => {
  const { threadState } = await requireRegistry();
  const root = await workspace(t);
  const first = request({ entryId: 'entry.main', threadId: '../../thread/with spaces', runId: '../../run' });
  const a = threadState(first, root).dataDir;
  assert.equal(threadState({ ...first, runId: 'another-run' }, root).dataDir, a);
  assert.notEqual(threadState({ ...first, threadId: 'fresh-thread' }, root).dataDir, a);
  assert.notEqual(threadState({ ...first, entryId: 'other.entry' }, root).dataDir, a);
  const threadless = threadState({ ...first, threadId: null }, root).dataDir;
  assert.equal(threadless, join(root, 'adapters', digest(first.entryId), 'runs', digest(first.runId)));
  assert.notEqual(threadState({ ...first, threadId: null, runId: 'other-run' }, root).dataDir, threadless);
  assert.equal(a, join(root, 'adapters', digest(first.entryId), 'threads', digest(first.threadId)));
});

for (const level of ['adapters', 'entry', 'threads', 'thread']) {
  test(`thread state refuses permissive existing permissions at ${level}`, async t => {
    const { threadState } = await requireRegistry();
    const root = await workspace(t), body = request();
    threadState(body, root);
    const parts = ['adapters', digest(body.entryId), 'threads', digest(body.threadId)];
    const index = ['adapters', 'entry', 'threads', 'thread'].indexOf(level);
    await chmod(join(root, ...parts.slice(0, index + 1)), 0o755);
    assert.throws(() => threadState(body, root), 'Existing state must not retain group/world access');
  });
}

for (const level of ['adapters', 'entry', 'threads', 'thread']) {
  test(`thread state rejects a symlink at ${level}`, async t => {
    const { threadState } = await requireRegistry();
    const root = await workspace(t);
    const outside = await workspace(t);
    const body = request();
    const parts = ['adapters', digest(body.entryId), 'threads', digest(body.threadId)];
    const index = ['adapters', 'entry', 'threads', 'thread'].indexOf(level);
    await mkdir(join(root, ...parts.slice(0, index)), { recursive: true });
    await symlink(outside, join(root, ...parts.slice(0, index + 1)));
    await assert.rejects(async () => threadState(body, root));
  });
}
