// The CLI bundle's load-site gate and @omega/core's forged-tool realm (release review of 2026-10-31). At RC1 the gate refused the eight node:vm sites of packages/core/dist/forged-context.js, so
// `node packages/cli/scripts/bundle.mjs` (CI cli-bundle-update, release.yml, the publish build) failed. The
// fixture is that module exactly as esbuild inlined it into the RC1 bundle (chunk text from its banner to the next,
// byte for byte). The module is pinned whole: a digest of its text after canonicalising only the names it binds, so
// any change to its bundled text fails, and no other module may load node:vm in any form.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkLoadSites } from './load-sites.mjs';

// Spelled out rather than imported so this file loads, and fails on its assertions, at RC1.
const FORGED_CONTEXT_MODULE = 'packages/core/dist/forged-context.js';

const FORGED = readFileSync(new URL('./load-sites-forged-context.fixture.txt', import.meta.url), 'utf8');
// The resolver must hold at least one site, or the check reports that it cannot attribute sites.
const RESOLVER = '// packages/studio/dist/module-scope.js\nexport async function load(name) { return import(name); }\n';
// A module after the forged one, as in the real chunk (the next banner ends the pinned segment).
const NEXT = '// packages/core/dist/forge-compile.js\nexport function isEmptyResult(value) { return value === undefined; }\n';
const check = (forged) => checkLoadSites({ 'chunks/chunk-a.mjs': `${RESOLVER}${forged}${NEXT}` });
const pinProblems = (result) => result.problems.filter((problem) => /does not match its pin|\(vm\) starts JavaScript|loads node:vm/.test(problem));
const replaceOnce = (text, from, to) => {
  assert.equal(text.split(from).length, 2, `expected exactly one ${JSON.stringify(from)} in the fixture`);
  return text.replace(from, to);
};
const fails = (forged, pattern = /does not match its pin/) => {
  const problems = pinProblems(check(forged));
  assert.ok(problems.some((problem) => pattern.test(problem)), problems.join('\n') || 'no pin problem');
};

test('the forged-tool realm as the RC1 bundle inlines it passes the gate: its eight vm sites and its node:vm import', () => {
  assert.ok(FORGED.startsWith(`// ${FORGED_CONTEXT_MODULE}\n`));
  const result = check(FORGED);
  assert.deepEqual(result.problems, []);
  const sites = result.sites.filter((site) => site.module === FORGED_CONTEXT_MODULE);
  assert.equal(sites.filter((site) => site.kind === 'vm' && site.call === 'new Script').length, 5);
  assert.equal(sites.filter((site) => site.kind === 'vm' && site.call === 'runInContext').length, 3);
  assert.deepEqual(sites.filter((site) => site.kind === 'module').map((site) => site.literal), ['node:vm']);
});

test("esbuild's renames of the module's own names still match: Script2, text3, settle2, reply5", () => {
  let renamed = replaceOnce(FORGED, 'import { Script, constants', 'import { Script as Script2, constants');
  renamed = renamed.replaceAll('new Script(', 'new Script2(').replaceAll('text2', 'text3').replaceAll('settle(', 'settle2(').replaceAll('reply2', 'reply5');
  assert.notEqual(renamed, FORGED);
  assert.deepEqual(pinProblems(check(renamed)), []);
});

test('an inconsistent rename fails: one reference no longer names its declaration', () => {
  fails(replaceOnce(FORGED, '  if (!("pending" in reply))', '  if (!("pending" in reply3))'));
});

test('an import that keeps the local name but imports something else fails', () => {
  fails(replaceOnce(FORGED, 'import { Script, constants', 'import { compileFunction as Script, constants'));
});

test('a property key renamed everywhere fails: keys are never canonicalised', () => {
  fails(FORGED.replaceAll('filename:', 'importModuleDynamically:'));
});

test('a pinned site moved under a function expression of the same name fails', () => {
  const without = replaceOnce(FORGED, '    new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" });\n    return true;', '    void 0;\n    return true;');
  fails(`${without}globalThis.extra = function forgedBodyParses(code, symbol) { return new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" }); };\n`);
});

test('a pinned site moved into a block-scoped declaration or a void function of the same name fails', () => {
  const without = replaceOnce(FORGED, '    new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" });\n    return true;', '    void 0;\n    return true;');
  fails(`${without}{ function forgedBodyParses(code, symbol) { return new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" }); } }\n`);
  fails(`${without}void function forgedBodyParses(code, symbol) { new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" }); };\n`);
});

test('a ninth vm site fails, even when it repeats a pinned expression', () => {
  fails(`${FORGED}function extra(body, context) { return body.runInContext(context); }\n`);
});

test('a vm call under another name inside the module fails', () => {
  fails(replaceOnce(FORGED, 'import { Script, constants as vmConstants, createContext } from "node:vm";', 'import { Script, constants as vmConstants, createContext, runInNewContext as evaluate } from "node:vm";'));
  fails(`${FORGED}var probe = evaluate;\n`);
});

test('a changed option, a deep prelude edit, a changed receiver and a removed site all fail', () => {
  fails(replaceOnce(FORGED, 'const body = new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" })',
    'const body = new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js", importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER })'));
  fails(replaceOnce(FORGED, 'const report = stringify({ codeGenerationFromStrings: strings, wasmCodeGeneration: wasm });',
    'const report = stringify({ codeGenerationFromStrings: false, wasmCodeGeneration: false });'));
  fails(replaceOnce(FORGED, 'script.runInContext(context, { timeout: FORGED_EXEC_TIMEOUT_MS })', 'vm.runInContext(context, otherContext)'));
  fails(replaceOnce(FORGED, 'var POLL = new Script(', 'var POLL = ('));
});

test('any change to the bundled text, even a kept comment or a space, fails', () => {
  fails(replaceOnce(FORGED, 'var reports = /* @__PURE__ */ new WeakMap();', 'var reports = new WeakMap();'));
  fails(replaceOnce(FORGED, 'var created = 0;', 'var created  = 0;'));
});

test('a forged-tool module that does not parse fails', () => {
  fails(`${FORGED}function broken( {\n`);
});

test('a forged-tool module replaced by code with no vm site still fails its pin', () => {
  fails(`// ${FORGED_CONTEXT_MODULE}\nexport function compileForgedBody(code) { return new Function("input", code); }\n`);
  fails(`// ${FORGED_CONTEXT_MODULE}\nfunction broken( {\n`);
});

test('a forged-tool module that does not match its pin gets one problem that names the pin, not the resolver remedy', () => {
  const { problems } = check(replaceOnce(FORGED, 'var created = 0;', 'var created = 1;'));
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /does not match its pin/);
  assert.doesNotMatch(problems[0], /route it through/);
});

const VM_REFUSED = /loads node:vm|loads a builtin whose name this check cannot read/;

test('the resolver may not load node:vm either: getBuiltinModule takes only a string literal, there too', () => {
  for (const code of ['const vm = process.getBuiltinModule("node:vm");', 'const target = "node:vm";\nconst vm = process.getBuiltinModule(target);']) {
    const problems = checkLoadSites({ 'chunks/r.mjs': `${RESOLVER}${code}\n` }).problems;
    assert.ok(problems.some((problem) => VM_REFUSED.test(problem)), `${code}\n${problems.join('\n')}`);
  }
});

test('getBuiltinModule in any form other than a direct call with a literal is refused', () => {
  for (const code of [
    'const target = "node:fs"; function probe(target) { return process.getBuiltinModule(target); } probe("node:vm");',
    'const args = ["node:vm"]; const vm = process.getBuiltinModule.apply(process, args);',
    'const vm = process.getBuiltinModule["call"](process, "node:vm");',
    'const load = process.getBuiltinModule; const vm = load("vm");',
    'const { getBuiltinModule } = process; const vm = getBuiltinModule("vm");'
  ]) {
    const problems = checkLoadSites({ 'chunks/chunk-a.mjs': `${RESOLVER}// packages/core/dist/other.js\n${code}\n` }).problems;
    assert.ok(problems.some((problem) => problem.includes('loads a builtin whose name this check cannot read')), `${code}\n${problems.join('\n')}`);
  }
  const fine = checkLoadSites({ 'chunks/chunk-a.mjs': `${RESOLVER}// packages/core/dist/other.js\nconst fs = process.getBuiltinModule("node:fs");\n` }).problems;
  assert.deepEqual(fine, []);
});

test('a file only named like the forged-tool module, with no banner, gets no exception', () => {
  const problems = checkLoadSites({
    'chunks/r.mjs': RESOLVER,
    [FORGED_CONTEXT_MODULE]: 'export function evaluate(script, context) { return script.runInContext(context); }\n'
  }).problems;
  assert.ok(problems.some((problem) => /\(vm\) starts JavaScript outside/.test(problem)), problems.join('\n'));
});

test('a node -e program in a shipped shell script may not load node:vm', () => {
  const problems = checkLoadSites({
    'chunks/r.mjs': RESOLVER,
    'apply-bundle-swap.sh': `#!/bin/sh\nnode -e 'require("node:vm").runInThisContext(process.argv[1])' "$1"\n`
  }).problems;
  assert.ok(problems.some((problem) => problem.includes('node:vm')), problems.join('\n'));
});

test('the same sites in any other module still fail', () => {
  const moved = FORGED.replace(`// ${FORGED_CONTEXT_MODULE}\n`, '// packages/core/dist/some-other-module.js\n');
  const problems = pinProblems(check(moved));
  assert.equal(problems.filter((problem) => problem.includes('(vm) starts JavaScript outside')).length, 8);
  assert.ok(problems.some((problem) => problem.includes('loads node:vm')));
  assert.ok(problems.every((problem) => problem.includes('some-other-module.js')));
});

test('no other module may load node:vm in any form, even without a vm call', () => {
  for (const chunk of [
    'import { Script } from "node:vm";',
    'import { runInNewContext as evaluate } from "vm";',
    'import * as vm from "node:vm";',
    'import vm from "vm";',
    'export { Script } from "node:vm";',
    'const vm = await import("node:vm");',
    'const vm = require("vm");',
    'const vm = process.getBuiltinModule("node:vm");',
    'const target = "node:vm"; const vm = process.getBuiltinModule(target);',
    'const vm = process["getBuiltinModule"]("vm");',
    'const vm = process.getBuiltinModule.call(process, "node:vm");',
    'const vm = process.getBuiltinModule.apply(process, ["vm"]);'
  ]) {
    const problems = checkLoadSites({ 'chunks/chunk-a.mjs': `${RESOLVER}// packages/core/dist/forged-context-helper.js\n${chunk}\n` }).problems;
    assert.ok(problems.some((problem) => VM_REFUSED.test(problem)), `${chunk}\n${problems.join('\n')}`);
  }
});

test('other vm kinds in any module are refused as before', () => {
  for (const chunk of ['vm.runInThisContext(code);', 'runInNewContext(code, ctx);', 'new vm.Script(code);', 'compileFunction(code, []);']) {
    const problems = checkLoadSites({ 'chunks/chunk-a.mjs': `${RESOLVER}// packages/core/dist/forged-context-helper.js\n${chunk}\n` }).problems;
    assert.ok(problems.some((problem) => /\(vm\) starts JavaScript outside/.test(problem)), chunk);
  }
});
