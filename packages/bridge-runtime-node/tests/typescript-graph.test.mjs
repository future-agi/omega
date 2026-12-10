import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { packageRoot, put, workspace } from './helpers.mjs';

// A LangGraph.js project is written in TypeScript with ESM `.js` specifiers; the runtime loads it with Node's own type stripping.
const registryUrl = pathToFileURL(join(packageRoot, 'src/registry.mjs')).href;
const resolutionUrl = pathToFileURL(join(packageRoot, 'src/typescript-resolution.mjs')).href;
const sdkProject = process.env.ROW13_SDK_PROJECT;

test('a TypeScript graph module imports its siblings by their .js, extensionless and directory specifiers', async t => {
  const { installTypeScriptResolution } = await import(resolutionUrl);
  const root = realpathSync(await workspace(t));
  await put(root, 'package.json', '{"type":"module"}');
  await put(root, 'src/state.ts', 'export interface State { value: string }\nexport const initial: State = { value: "ts" };\n');
  await put(root, 'src/util/index.ts', 'export const util = "dir";\n');
  await put(root, 'src/plain.js', 'export const plain = "js";\n');
  await put(root, 'src/other.mts', 'export const other = "mts";\n');
  await put(root, 'src/agent.ts', [
    'import { initial, type State } from "./state.js";',
    'import { util } from "./util";',
    'import { plain } from "./plain.js";',
    'import { other } from "./other.mjs";',
    'export const graph: State & { util: string; plain: string; other: string } = { ...initial, util, plain, other };',
    ''
  ].join('\n'));
  installTypeScriptResolution(root);
  const module = await import(pathToFileURL(join(root, 'src/agent.ts')).href);
  assert.deepEqual(module.graph, { value: 'ts', util: 'dir', plain: 'js', other: 'mts' });
});

test('resolution never leaves the project and never rewrites a specifier that already resolves', async t => {
  const { installTypeScriptResolution } = await import(resolutionUrl);
  const root = realpathSync(await workspace(t)), outside = realpathSync(await workspace(t));
  await put(outside, 'secret.ts', 'export const secret = "outside";\n');
  await mkdir(join(root, 'src'), { recursive: true });
  await symlink(join(outside, 'secret.ts'), join(root, 'src/linked.ts'));
  await put(root, 'src/escape.ts', `import { secret } from "../../${outside.split('/').slice(-1)[0]}/secret.js";\nexport const value = secret;\n`);
  await put(root, 'src/link.ts', 'import { secret } from "./linked.js";\nexport const value = secret;\n');
  await put(root, 'src/both.js', 'export const which = "js";\n');
  await put(root, 'src/both.ts', 'export const which = "ts";\n');
  await put(root, 'src/pick.ts', 'import { which } from "./both.js";\nexport const value = which;\n');
  installTypeScriptResolution(root);
  await assert.rejects(import(pathToFileURL(join(root, 'src/escape.ts')).href), { code: 'ERR_MODULE_NOT_FOUND' });
  await assert.rejects(import(pathToFileURL(join(root, 'src/link.ts')).href), { code: 'ERR_MODULE_NOT_FOUND' });
  assert.equal((await import(pathToFileURL(join(root, 'src/pick.ts')).href)).value, 'js');
});

test('enums, namespaces, parameter properties and type-only imports without `type` all load', async t => {
  const { installTypeScriptResolution } = await import(resolutionUrl);
  const root = realpathSync(await workspace(t));
  await put(root, 'package.json', '{"type":"module"}');
  await put(root, 'src/types.ts', 'export interface Config { value: number }\n');
  await put(root, 'src/agent.ts', [
    'import { Config } from "./types.js";',
    'enum Mode { A, B }',
    'namespace Util { export const twice = (n: number) => n * 2; }',
    'class Holder { constructor(public readonly config: Config) {} }',
    'export const graph = { mode: Mode.B, twice: Util.twice(2), value: new Holder({ value: 7 }).config.value };',
    ''
  ].join('\n'));
  installTypeScriptResolution(root);
  assert.deepEqual((await import(pathToFileURL(join(root, 'src/agent.ts')).href)).graph, { mode: 1, twice: 4, value: 7 });
});

test('a TypeScript module that does not compile is one fixed load error, not a stack trace', async t => {
  const root = realpathSync(await workspace(t));
  await put(root, 'package.json', '{"type":"module"}');
  await put(root, 'src/agent.ts', 'export const graph = ;\n');
  const { selectLangGraph, LangGraphSelectionError } = await import(registryUrl);
  await assert.rejects(selectLangGraph(root, 'agent', './src/agent.ts', 'graph'), error => {
    assert.ok(error instanceof LangGraphSelectionError);
    assert.equal(error.message, 'typescript_invalid');
    return true;
  });
});

for (const extension of ['ts', 'mts', 'cts']) {
  test(`selectLangGraph accepts a .${extension} module and reports a missing export as before`, async t => {
    const root = realpathSync(await workspace(t));
    await put(root, 'package.json', '{"type":"module"}');
    await put(root, `src/agent.${extension}`, 'export const present: number = 1;\n');
    const { selectLangGraph, LangGraphSelectionError } = await import(registryUrl);
    await assert.rejects(selectLangGraph(root, 'agent', `./src/agent.${extension}`, 'graph'), error => {
      assert.ok(error instanceof LangGraphSelectionError);
      assert.equal(error.message, 'export_not_found');
      return true;
    });
  });
}

test('the stock LangGraph.js starter graph.ts becomes one entry named after the graph id', { skip: sdkProject === undefined && 'NOT_RUN: ROW13_SDK_PROJECT names no installed @langchain/langgraph project' }, async t => {
  const root = realpathSync(await workspace(t));
  await mkdir(join(root, 'node_modules/@langchain'), { recursive: true });
  for (const name of ['langgraph', 'core']) {
    assert.ok(existsSync(join(sdkProject, 'node_modules/@langchain', name)));
    await symlink(realpathSync(join(sdkProject, 'node_modules/@langchain', name)), join(root, 'node_modules/@langchain', name), 'dir');
  }
  await put(root, 'package.json', '{"type":"module"}');
  const starter = join(packageRoot, 'fixtures/langgraph-js/new-langgraphjs-project/src/agent');
  const { readFile } = await import('node:fs/promises');
  for (const file of ['graph.ts', 'state.ts']) await put(root, `src/agent/${file}`, await readFile(join(starter, file)));
  const { selectLangGraph } = await import(registryUrl);
  const catalog = await selectLangGraph(root, 'agent', './src/agent/graph.ts', 'graph');
  assert.deepEqual([...catalog.keys()], ['agent']);
});

test('a CommonJS-style .ts in a package with no type loads as CommonJS, and a .cts always does', async t => {
  const { installTypeScriptResolution } = await import(resolutionUrl);
  const root = realpathSync(await workspace(t));
  await put(root, 'package.json', '{}');
  await put(root, 'src/plain.ts', 'const fs = require("node:fs");\nmodule.exports = { kind: typeof fs.readFileSync as string };\n');
  await put(root, 'src/named.cts', 'import fs = require("node:fs");\nexport const kind: string = typeof fs.readFileSync;\n');
  installTypeScriptResolution(root);
  assert.equal((await import(pathToFileURL(join(root, 'src/plain.ts')).href)).default.kind, 'function');
  assert.equal((await import(pathToFileURL(join(root, 'src/named.cts')).href)).default.kind, 'function');
});

test('a .cts graph export is found although CommonJS hides its names', { skip: sdkProject === undefined && 'NOT_RUN: ROW13_SDK_PROJECT names no installed @langchain/langgraph project' }, async t => {
  const root = realpathSync(await workspace(t));
  await mkdir(join(root, 'node_modules/@langchain'), { recursive: true });
  for (const name of ['langgraph', 'core']) await symlink(realpathSync(join(sdkProject, 'node_modules/@langchain', name)), join(root, 'node_modules/@langchain', name), 'dir');
  await put(root, 'package.json', '{"type":"module"}');
  await put(root, 'src/agent.cts', [
    'import { StateGraph, START, END, MessagesAnnotation } from "@langchain/langgraph";',
    'export const graph = new StateGraph(MessagesAnnotation).addNode("m", () => ({ messages: [] })).addEdge(START, "m").addEdge("m", END).compile();',
    ''
  ].join('\n'));
  const { selectLangGraph } = await import(registryUrl);
  assert.deepEqual([...(await selectLangGraph(root, 'agent', './src/agent.cts', 'graph')).keys()], ['agent']);
});
