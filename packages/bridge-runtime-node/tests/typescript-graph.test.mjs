import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

/** The module as an installation holds it, outside the repository, whose node_modules has esbuild and TypeScript: with `compiler`, TypeScript beside it, as the npm package has it. */
async function installed(t, compiler) {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const base = realpathSync(await mkdtemp(join(tmpdir(), 'omega-installed-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  await put(base, 'omega/typescript-resolution.mjs', await readFile(join(packageRoot, 'src/typescript-resolution.mjs'), 'utf8'));
  if (compiler) await put(base, 'omega/typescript.mjs', `export { default } from ${JSON.stringify(pathToFileURL(realpathSync(join(packageRoot, '../../node_modules/typescript/lib/typescript.js'))).href)};\n`);
  return { root: join(base, 'project'), ...await import(pathToFileURL(join(base, 'omega/typescript-resolution.mjs')).href) };
}
const typeImports = {
  'package.json': '{"type":"module"}',
  'types.ts': 'export interface Config { value: number }\nexport type State = { value: number };\n',
  'agent.ts': [
    'import { Config } from "./types.js"; // Config is only a type',
    'import { State as Kept } from "./types.js";',
    'enum Mode { A, B }',
    'class Holder { constructor(public readonly config: Config) {} }',
    'const start: Kept = { value: 7 };',
    'export const graph = { mode: Mode.B, value: new Holder(start).config.value };',
    ''
  ].join('\n'),
  'plain.cts': 'import fs = require("node:fs");\nexport const kind: string = typeof fs.readFileSync;\n',
  'broken.ts': 'export const graph = ;\n'
};

test('the npm package, which has no esbuild, loads imports of types without `type`; the project needs no typescript', async t => {
  const { root, compileTypeScript, installTypeScriptResolution } = await installed(t, true);
  for (const [name, text] of Object.entries(typeImports)) await put(root, name, text);
  assert.throws(() => compileTypeScript(join(root, 'broken.ts'), 'module', root), { code: 'ERR_OMEGA_TYPESCRIPT', message: 'typescript_invalid' });
  installTypeScriptResolution(root);
  assert.deepEqual((await import(pathToFileURL(join(root, 'agent.ts')).href)).graph, { mode: 1, value: 7 });
  assert.equal((await import(pathToFileURL(join(root, 'plain.cts')).href)).default.kind, 'function');
});

test('with Node\'s own compiler alone such an import stays, and the module does not load', async t => {
  const { root, compileTypeScript, installTypeScriptResolution } = await installed(t, false);
  for (const [name, text] of Object.entries(typeImports)) await put(root, name, text);
  assert.match(compileTypeScript(join(root, 'agent.ts'), 'module', root), /import \{ Config \} from "\.\/types\.js"/);
  installTypeScriptResolution(root);
  await assert.rejects(import(pathToFileURL(join(root, 'agent.ts')).href));
});

// The same source does another thing by a setting of the project's tsconfig.json: decorators, and what a class field sees.
for (const compiler of ['esbuild', 'the TypeScript of the npm package']) {
  test(`decorators and class fields run as the project's tsconfig.json says, compiled with ${compiler}`, async t => {
    const { root, ...own } = await installed(t, true);
    const { installTypeScriptResolution } = compiler === 'esbuild' ? await import(resolutionUrl) : own;
    await put(root, 'package.json', '{"type":"module"}');
    await put(root, 'base.json', '{ "compilerOptions": { "experimentalDecorators": true } }\n');
    await put(root, 'old/tsconfig.json', '{ // decorators as they were before the standard\n  "extends": "../base.json", "include": ["**/*"] }\n');
    await put(root, 'meta/tsconfig.json', '{ "extends": "../base.json", "compilerOptions": { "emitDecoratorMetadata": true } }\n');
    await put(root, 'es2021/tsconfig.json', '{ "compilerOptions": { "target": "ES2021" } }\n');
    const decorated = 'const seen: unknown[] = [];\nconst kinds: string[] = [];\n(Reflect as any).metadata = (key: string) => { kinds.push(key); return () => undefined; };\n' +
      'function note(...given: unknown[]): any { seen.push(typeof given[1]); }\nclass Shop { @note open(day: string): void {} }\nexport const graph = { seen, kinds, name: new Shop().constructor.name };\n';
    const field = 'class Pair { twice = this.n * 2; constructor(private n: number) {} }\nexport const graph = new Pair(5).twice;\n';
    const injected = 'const seen: unknown[] = [];\nconst inject = (name: string) => (_target: unknown, _key: unknown, index: number) => { seen.push(name, index); };\n' +
      'class Shop { constructor(@inject("db") readonly db: unknown) {} }\nexport const graph = { seen, db: new Shop(1).db };\n';
    for (const folder of ['old', 'new', 'meta']) await put(root, `${folder}/agent.ts`, decorated);
    await put(root, 'old/injected.ts', injected);
    await put(root, 'es2021/agent.ts', field);
    await put(root, 'new/field.ts', field);
    installTypeScriptResolution(root);
    const run = async file => (await import(pathToFileURL(join(root, file)).href)).graph;
    assert.deepEqual(await run('old/agent.ts'), { seen: ['string'], kinds: [], name: 'Shop' }, 'the old kind is given the name of the method');
    assert.deepEqual(await run('new/agent.ts'), { seen: ['object'], kinds: [], name: 'Shop' }, 'the standard kind is given a context');
    assert.deepEqual((await run('meta/agent.ts')).kinds, ['design:type', 'design:paramtypes', 'design:returntype']);
    assert.deepEqual(await run('old/injected.ts'), { seen: ['db', 0], db: 1 });
    assert.equal(await run('es2021/agent.ts'), 10, 'set after the parameter property');
    assert.ok(Number.isNaN(await run('new/field.ts')), 'defined before it, as the standard says');
  });
}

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
