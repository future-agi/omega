import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { api, deadline, digest, events, fixtureRoot, installation, project, put, request, startRuntime, workspace } from '../../tests/helpers.mjs';

export const source = name => readFile(join(fixtureRoot, 'controls', name), 'utf8');
export async function adapterRuntime(t, { hook = false, suffix = '', transform = value => value, files } = {}) {
  const installed = await installation(t, [transform(await source('adapter.mjs')) + (hook ? '\n' + await source('forget.mjs') : '') + suffix]);
  const projectRoot = await project(t, files ?? { 'agent.mjs': "import '@bridge-fixture/native'; export const agent = { name: 'agent' };" });
  const runtime = await startRuntime(t, { root: installed.root, projectRoot });
  const response = await runtime.http(`${api}/describe`);
  runtime.entries = (await response.json()).entries;
  runtime.entryId = runtime.entries[0].id;
  return runtime;
}
export async function callableRuntime(t, text) {
  const projectRoot = await workspace(t);
  await put(projectRoot, 'agent.mjs', text ?? await source('callable.mjs'));
  const runtime = await startRuntime(t, { projectRoot, target: 'agent.mjs:invoke' });
  runtime.entryId = 'agent';
  return runtime;
}
export function bodyFor(runtime, overrides = {}) {
  const key = overrides.runId ?? 'run-one';
  const input = Object.fromEntries(['started', 'closing', 'closed', 'aborts', 'trailing'].map(name => [name, join(runtime.projectRoot, `${digest(key)}-${name}`)]));
  return request({ entryId: runtime.entryId, ...overrides, input: { ...input, ...overrides.input } });
}
export const threadDir = (runtime, entryId, threadId) => join(runtime.dataRoot, 'adapters', digest(entryId), 'threads', digest(threadId));
export async function seed(runtime, threadId = 'thread-one', entryId = runtime.entryId) {
  const directory = threadDir(runtime, entryId, threadId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, 'state'), 'synthetic-state', { mode: 0o600 });
  return directory;
}
export const cancel = (runtime, id) => runtime.http(`${api}/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
export const forget = (runtime, id, options = {}) => runtime.http(`${api}/threads/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export async function expectReply(promise, status, body) {
  const response = await promise;
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), body);
}
export async function accepted(runtime, id) {
  await expectReply(cancel(runtime, id), 202, { status: 'requested' });
}
export async function waitFor(file, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!existsSync(file) && Date.now() < end) await delay(10);
  assert.ok(existsSync(file), `Expected synthetic marker ${file}`);
}
export async function live(runtime, body) {
  const stream = events(await runtime.http(`${api}/runs`, { method: 'POST', body }));
  const first = await deadline(stream.next(), 3000, 'Missing established live-run frame');
  assert.equal(first.value.kind, 'custom');
  assert.equal(first.value.payload.name, 'ready');
  return { stream, first: first.value };
}
export async function collect(stream) {
  const frames = [];
  for await (const frame of stream) frames.push(frame);
  return frames;
}
export async function released(...files) {
  for (const file of files) if (file) await writeFile(file, 'release');
}
export async function plan(runtime, value) {
  await writeFile(join(runtime.projectRoot, 'forget-plan.json'), JSON.stringify(value));
}
export async function calls(runtime) {
  const file = join(runtime.projectRoot, 'forget-calls.jsonl');
  return existsSync(file) ? (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) : [];
}
export async function waitForCalls(runtime, count = 1) {
  const end = Date.now() + 3000;
  while ((await calls(runtime)).length < count && Date.now() < end) await delay(10);
  assert.equal((await calls(runtime)).length, count);
}
