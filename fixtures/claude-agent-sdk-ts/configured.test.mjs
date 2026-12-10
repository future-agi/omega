import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { child, copySdkOnly, declaration, genericFailure, loadRegistry, model, nativeMetadata, options, project, scratch, selected, setRows, setup, source, stateDir, success } from './helpers.mjs';
const timeout = 240000;

test('C1-01-declared-only', { timeout }, async t => {
  const { registry, adapters, dir, catalog } = await selected(t);
  assert.deepEqual([...catalog.keys()], ['agent.options']);
  const loaded = await import(pathToFileURL(path.join(dir, 'agent.ts')).href);
  assert.equal(catalog.get('agent.options').agent, loaded.options);
  await writeFile(path.join(dir, 'poison.ts'), "throw new Error('UNDECLARED_IMPORT');\n");
  const startupDir = await scratch(t);
  for (const [name, body] of [['delayed', 'import time\ntime.sleep(60)\n'], ['exited', 'raise SystemExit(2)\n']]) {
    const serviceFile = path.join(startupDir, `${name}.py`);
    await writeFile(serviceFile, body);
    let processModel;
    const began = Date.now();
    await assert.rejects(model(t, { serviceFile, readyTimeoutMs: 100, onSpawn: value => { processModel = value; } }), { message: 'MODEL_START_FAILED' });
    assert.ok(Date.now() - began < 5000, 'MODEL_STARTUP_CLEANUP_UNBOUNDED');
    assert.ok(processModel.exitCode !== null || processModel.signalCode !== null, 'MODEL_STARTUP_CHILD_REMAINS');
    assert.ok(processModel.stdin.destroyed && processModel.stdout.destroyed, 'MODEL_STARTUP_PIPE_REMAINS');
  }
  const service = await model(t);
  const runtime = await child(t, dir, await scratch(t), service.endpoint);
  assert.deepEqual((await runtime.describe()).map(e => e.id), ['agent.options']);
  await runtime.idle();
  assert.equal((await service.metrics()).requests, 0);
  await setRows(dir, []);
  assert.equal((await registry.discover(dir, adapters)).size, 0);
  await writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
  await rm(path.join(dir, 'poison.ts'));
  assert.equal((await registry.discover(dir, adapters)).size, 0, 'No options-shape inference');
});

test('C1-02-atomic-declarations', { timeout }, async t => {
  const { registry, adapters } = await selected(t);
  const badRows = [null, {}, [null], [declaration({ extra: true })], [declaration({ framework: 'unknown' })],
    [declaration({ export: '_private' })], [declaration({ export: '__file__' })], [declaration({ export: '' })],
    [declaration({ module: '/agent.ts' })], [declaration({ module: 'https://invalid.example/a.ts' })],
    [declaration({ module: './x/../agent.ts' })], [declaration({ module: './a.txt' })],
    [declaration({ module: './missing.ts' })], [declaration({ export: 'a'.repeat(65) })],
    [declaration(), declaration({ module: './missing.ts' })],
    [declaration(), declaration({ framework: 'unknown', export: 'other' })],
    [declaration(), declaration()], Array.from({ length: 65 }, () => declaration())];
  for (const rows of badRows) {
    const dir = await project(t, { rows });
    await writeFile(path.join(dir, 'agent.ts'), "throw new Error('IMPORTED_BEFORE_VALIDATION');\n");
    let error;
    try { await registry.discover(dir, adapters); } catch (e) { error = e; }
    assert.ok(error, 'MALFORMED_CATALOG_ACCEPTED');
    assert.equal(error.message, 'Invalid adapter contract', 'DECLARATIONS_MUST_VALIDATE_BEFORE_IMPORT');
  }
  const dir = await project(t);
  await symlink(path.join(dir, 'agent.ts'), path.join(dir, 'link.ts'));
  await setRows(dir, [declaration({ module: './link.ts' })]);
  await assert.rejects(registry.discover(dir, adapters));
  await mkdir(path.join(dir, 'real'));
  await symlink(path.join(dir, 'real'), path.join(dir, 'linked'));
  await writeFile(path.join(dir, 'real/a.ts'), source(options));
  await setRows(dir, [declaration({ module: './linked/a.ts' })]);
  await assert.rejects(registry.discover(dir, adapters));
  await setRows(dir, [declaration()]);
  await assert.rejects(registry.discover(dir, adapters.map(a => ({ ...a, select: undefined }))));
  await setRows(dir, [declaration({ export: 'absent' })]);
  await assert.rejects(registry.discover(dir, adapters));
  const many = await project(t, { rows: Array.from({ length: 64 }, (_, i) => declaration({ export: `a${i}` })) });
  await writeFile(path.join(many, 'agent.ts'), Array.from({ length: 64 }, (_, i) => `export const a${i} = {};`).join('\n'));
  assert.equal((await registry.discover(many, adapters)).size, 64);
  const duplicate = await project(t, { rows: [declaration({ module: './a.b.ts' }), declaration({ module: './a/b.ts' })] });
  await mkdir(path.join(duplicate, 'a'));
  for (const file of ['a.b.ts', 'a/b.ts']) await writeFile(path.join(duplicate, file), "throw new Error('IMPORTED_BEFORE_VALIDATION');");
  await assert.rejects(registry.discover(duplicate, adapters), { message: 'Invalid adapter contract' });
  const big = await project(t, { rows: [] });
  const pkg = await readFile(path.join(big, 'package.json'), 'utf8');
  await writeFile(path.join(big, 'package.json'), pkg + ' '.repeat(1048576 - Buffer.byteLength(pkg)));
  assert.equal((await registry.discover(big, adapters)).size, 0);
  await writeFile(path.join(big, 'package.json'), pkg + ' '.repeat(1048577 - Buffer.byteLength(pkg)));
  await assert.rejects(registry.discover(big, adapters));
  const invalid = await project(t, { value: { env: { forbidden: 'PRIVATE_OPTION_VALUE' } } });
  const runtime = await child(t, invalid, await scratch(t));
  const entries = await runtime.describe();
  assert.equal(entries[0].loadError.code, 'discovery_failed');
  assert.ok(!JSON.stringify(entries).includes('PRIVATE_OPTION_VALUE'));
});

test('C1-03-whitelist-identity', { timeout }, async t => {
  const registry = await loadRegistry();
  const adapter = (await registry.loadAdapters()).find(a => a.ADAPTER_ID === 'claude-agent-sdk');
  assert.ok(adapter, 'CONFIGURED_ADAPTER_MISSING');
  const dir = await project(t);
  const module = value => Object.freeze({ options: value, __name__: 'agent', __file__: path.join(dir, 'agent.ts') });
  const valid = [{}, options, { allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'], disallowedTools: ['Bash'], tools: ['Read'], cwd: dir, model: 'arbitrary-model', systemPrompt: '', maxTurns: 1, maxBudgetUsd: 0 }];
  for (const value of valid) {
    const selected = adapter.select(module(value), 'options');
    assert.deepEqual(Object.keys(selected).sort(), ['agent', 'entry']);
    assert.equal(selected.agent, value);
    assert.deepEqual(adapter.find(module(value)), []);
    assert.equal(selected.entry.id, 'agent.options');
    assert.equal(selected.entry.framework, '@anthropic-ai/claude-agent-sdk');
    assert.deepEqual(selected.entry.inputSchema, { type: 'string' });
  }
  let getterCalls = 0;
  const accessor = Object.defineProperty({}, 'model', { get() { getterCalls++; return 'PRIVATE_OPTION_VALUE'; } });
  const arrayAccessor = [];
  Object.defineProperty(arrayAccessor, '0', { get() { getterCalls++; return 'Read'; } });
  const extraArray = Object.assign(['Read'], { extra: 'PRIVATE_OPTION_VALUE' });
  const invalid = [null, [], () => {}, new Date(), { unknown: 'PRIVATE_OPTION_VALUE' }, { env: {} }, { hooks: {} }, { resume: 'x' },
    { model: undefined }, { model: '' }, { model: '\u0000' }, { cwd: 'relative' }, { cwd: path.join(dir, 'absent') }, { systemPrompt: {} }, { permissionMode: 'default' },
    { permissionMode: 'acceptEdits' }, { permissionMode: 'plan' }, { permissionMode: 'auto' }, { permissionMode: 'bypassPermissions' },
    { maxTurns: 0 }, { maxTurns: 1.5 }, { maxTurns: NaN }, { maxTurns: Infinity }, { maxTurns: '1' },
    { maxBudgetUsd: -1 }, { maxBudgetUsd: Infinity }, { includePartialMessages: true }, { settingSources: ['user'] },
    { strictMcpConfig: false }, { tools: { type: 'preset' } }, { tools: ['mcp__x'] }, { tools: Array(1) },
    { tools: arrayAccessor }, { tools: extraArray }, accessor, { [Symbol('private')]: true },
    Object.defineProperty({}, 'unknown', { value: true })];
  for (const value of invalid) assert.throws(() => adapter.select(module(value), 'options'), { message: 'Unsupported Claude Agent SDK options' });
  assert.equal(getterCalls, 0);
  const mutable = {};
  adapter.select(module(mutable), 'options');
  mutable.resume = 'PRIVATE_OPTION_VALUE';
  const stream = adapter.run(mutable, 'hello', { entryId: 'agent.options', resume: null, dataDir: dir, contentLane: true });
  assert.equal(typeof stream.then, 'undefined');
  await assert.rejects(stream.next(), { message: 'Unsupported Claude Agent SDK options' });
});

test('C1-04-module-relative-sdk', { timeout }, async t => {
  await selected(t);
  const service = await model(t);
  for (const mode of ['missing', 'wrong-version', 'missing-native']) {
    const dir = await project(t);
    if (mode !== 'missing') {
      const sdk = await copySdkOnly(dir);
      if (mode === 'wrong-version') {
        const file = path.join(sdk, 'package.json');
        const manifest = JSON.parse(await readFile(file, 'utf8'));
        manifest.version = '0.0.0';
        await writeFile(file, JSON.stringify(manifest));
      }
    }
    const runtime = await child(t, dir, await scratch(t), service.endpoint);
    assert.equal((await runtime.describe())[0].id, 'agent.options');
    genericFailure(await runtime.run('hello'));
    await runtime.idle();
  }
  assert.equal((await service.metrics()).requests, 0);
  const dir = await project(t, { sdk: true });
  const runtime = await child(t, dir, await scratch(t), service.endpoint);
  success(await runtime.run('[fixture:first=relative]'), 'relative', 1);
  await runtime.idle();
  assert.ok((await service.metrics()).accepted > 0);
});

test('C2-01-native-restart-isolation', { timeout }, async t => {
  const { runtime, service, dir, data } = await setup(t);
  success(await runtime.run('[fixture:first=alpha]'), 'alpha', 1);
  const a = await nativeMetadata(data);
  success(await runtime.run('second'), 'alpha', 2);
  success(await runtime.run('[fixture:first=beta]', { threadId: 'other' }), 'beta', 1);
  const b = await nativeMetadata(data, 'agent.options', 'other');
  assert.notEqual(a.pointer.session_id, b.pointer.session_id);
  await runtime.idle();
  await runtime.stop();
  await setRows(dir, [declaration(), declaration({ export: 'other' })]);
  const restarted = await child(t, dir, data, service.endpoint);
  assert.notEqual(restarted.pid, runtime.pid);
  success(await restarted.run('third'), 'alpha', 3);
  assert.deepEqual((await nativeMetadata(data)).pointer, a.pointer);
  success(await restarted.run('[fixture:first=entry]', { entryId: 'agent.other' }), 'entry', 1);
  const c = await nativeMetadata(data, 'agent.other', 'thread');
  assert.notEqual(c.pointer.session_id, a.pointer.session_id);
  success(await restarted.run('fresh', { threadId: 'fresh' }), null, 1);
  await restarted.idle();
  assert.equal((await service.metrics()).refused, 0);
});

test('C2-02-state-config-mismatch', { timeout }, async t => {
  const { runtime, service, dir, data } = await setup(t);
  success(await runtime.run('[fixture:first=state]'), 'state', 1);
  const metadata = await nativeMetadata(data);
  const pointerPath = path.join(metadata.dir, 'session.json');
  const original = await readFile(pointerPath, 'utf8');
  for (const broken of ['{', '{"session_id":"foreign"}', '{"session_id":"x","history":[]}']) {
    await writeFile(pointerPath, broken);
    const before = (await service.metrics()).requests;
    genericFailure(await runtime.run('refuse'));
    assert.equal((await service.metrics()).requests, before);
    assert.equal(await readFile(pointerPath, 'utf8'), broken);
  }
  await writeFile(pointerPath, original);
  await rename(metadata.file, metadata.file + '.held');
  genericFailure(await runtime.run('missing-native-file'));
  await rename(metadata.file + '.held', metadata.file);
  await rm(pointerPath);
  genericFailure(await runtime.run('missing-pointer'));
  await writeFile(pointerPath, original);
  const configPath = path.join(metadata.dir, 'config-digest.json');
  await rename(configPath, configPath + '.held');
  genericFailure(await runtime.run('missing-config-binding'));
  await rename(configPath + '.held', configPath);
  const concurrent = await Promise.all([runtime.run('serialized-a'), runtime.run('serialized-b')]);
  const turns = concurrent.map(frames => JSON.parse(frames.at(-1).payload.output).user_turns).sort();
  assert.deepEqual(turns, [2, 3]);
  await runtime.stop();
  await writeFile(path.join(dir, 'agent.ts'), source({ ...options, systemPrompt: 'CHANGED_SYSTEM' }));
  const changed = await child(t, dir, data, service.endpoint);
  const before = (await service.metrics()).requests;
  genericFailure(await changed.run('changed-config'));
  assert.equal((await service.metrics()).requests, before);
  assert.equal(await readFile(pointerPath, 'utf8'), original);
});

test('C3-01-real-model-role-boundary', { timeout }, async t => {
  const { runtime, service } = await setup(t);
  success(await runtime.run('[fixture:first=wire]'), 'wire', 1);
  success(await runtime.run('next'), 'wire', 2);
  const metrics = await service.metrics();
  assert.ok(metrics.accepted >= 2);
  assert.equal(metrics.refused, 0);
  assert.equal(metrics.other_routes, 0, 'UNEXPECTED_MODEL_ROUTE');
  assert.ok(metrics.system_prompt_separate >= 2);
  assert.ok(metrics.roles.user >= 2);
  assert.ok(metrics.roles.assistant >= 1);
  assert.ok(metrics.roles.system >= 1, 'ACTUAL_TS_SYSTEM_ROLE_TRAFFIC_NOT_OBSERVED');
  assert.equal(metrics.roles.other, 0);
  assert.equal(metrics.blocks.other, 0);
  await runtime.idle();
});

test('C3-02-content-and-errors', { timeout }, async t => {
  const { runtime, service, data } = await setup(t);
  success(await runtime.run('[fixture:first=lane]'), 'lane', 1);
  success(await runtime.run('[fixture:first=lane]', { threadId: 'quiet', contentLane: false }), 'lane', 1, false);
  const before = (await service.metrics()).requests;
  for (const input of [null, {}, ['system', 'user'], 1]) genericFailure(await runtime.run(input));
  assert.equal((await service.metrics()).requests, before);
  const pointer = path.join(stateDir(data), 'session.json');
  const previous = await readFile(pointer, 'utf8');
  genericFailure(await runtime.run('[fixture:error]'));
  assert.equal(await readFile(pointer, 'utf8'), previous);
  assert.ok((await service.metrics()).forced_errors >= 1);
  await runtime.idle();
});
