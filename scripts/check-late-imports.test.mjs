import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import { checkSource } from './check-late-imports.mjs';
const ts = createRequire(path.join(process.cwd(), 'package.json'))('typescript');
const check = text => checkSource(ts, 'packages/example/src/file.ts', text);

test('reports the binding, read line and declaration line', () => {
  assert.deepEqual(check('const captured = utilTypes.isProxy;\nimport { types as utilTypes } from "node:util";'), [
    { file: 'packages/example/src/file.ts', line: 1, binding: 'utilTypes', importLine: 2, module: 'node:util', callPath: ['module@1', 'read utilTypes@1'] },
  ]);
});
test('default, namespace, aliases, shorthand and multiple declarations on one line', () => {
  const found = check('const a = [defaultValue, ns.key, { local }];\nimport defaultValue from "a"; import * as ns from "b"; import { value as local } from "c";');
  assert.deepEqual(found.map(f => f.binding), ['defaultValue', 'ns', 'local']);
});
test('early imports and reads after late imports are safe', () => {
  assert.deepEqual(check('import { x } from "a"; const a = x;\nimport { y } from "b"; const b = y;'), []);
});
test('deferred functions, methods, getters and default parameters stay untouched', () => {
  assert.deepEqual(check('function f(p = late) { return late; }\nconst g = () => late;\nconst o = { method() { return late; }, get value() { return late; } };\nclass C { field = late; method() { return late; } }\nimport { late } from "a";'), []);
});
test('block-local shadows do not read the import', () => {
  assert.deepEqual(check('{ const late = 1; console.log(late); }\ntry {} catch (late) { console.log(late); }\nimport { late } from "a";'), []);
});
test('type positions and type-only imports are not runtime reads', () => {
  assert.deepEqual(check('type T = typeof late;\ninterface I { late: late; }\nconst x = null as unknown as late;\nimport type { late } from "a";'), []);
  assert.deepEqual(check('type T = typeof late;\nconst x = null as unknown as late;\nimport { late, type Other } from "a";'), []);
});
test('property names, labels and plain writes are not reads', () => {
  assert.deepEqual(check('const a = { late: 1 }; const b = a.late; late: while(false) { break late; }\nlate = 2;\nimport { late } from "a";'), []);
});
test('class evaluation includes extends, static fields, static blocks and computed member names', () => {
  const found = check('class C extends Base { static x = late; static { use(late); } [late]() {} [late] = 0; }\nimport { Base, late } from "a";');
  assert.deepEqual(found.map(f => f.binding), ['Base', 'late', 'late', 'late', 'late']);
});
test('destructuring, enum, computed object names and compound assignment read now', () => {
  const found = check('const { [late]: a = late } = {}; enum E { A = late } const obj = { [late]: 1 }; late += 1;\nimport { late } from "a";');
  assert.equal(found.length, 5);
});
test('multiline imports preserve actual physical line numbers', () => {
  const found = check('// comment\nconst x = late;\n\nimport {\n value as late,\n} from "a";');
  assert.equal(found[0].line, 2); assert.equal(found[0].importLine, 4);
});
test('TSX component values and expressions read imported bindings', () => {
  const found = checkSource(ts, 'packages/example/src/file.tsx', 'const el = <Component value={late} />;\nimport { Component, late } from "a";');
  assert.deepEqual(found.map(f => f.binding), ['Component', 'late']);
});
test('declaration files and ambient classes are not runtime reads', () => {
  const text = 'declare class C extends Base {}\nimport { Base } from "a";';
  assert.deepEqual(check(text), []);
  assert.deepEqual(checkSource(ts, 'packages/example/src/file.d.ts', text), []);
});
test('CommonJS import-equals bindings are checked too', () => {
  const found = check('const x = util.types;\nimport util = require("node:util");');
  assert.equal(found.length, 1); assert.equal(found[0].binding, 'util');
  assert.deepEqual(check('type T = util.Types;\nimport type util = require("node:util");'), []);
});
test('decorators and computed object methods evaluate outside method bodies', () => {
  const found = check('@decorate(late) class C {}\nconst obj = { [late]() { return late; } };\nimport { decorate, late } from "a";');
  assert.deepEqual(found.map(f => f.binding), ['decorate', 'late', 'late']);
});
test('syntax errors fail closed', () => {
  assert.throws(() => check('const = ;'), /file.ts/);
});

test('parenthesized IIFE and function-expression .call execute now', () => {
  const found = check('(() => late)(); (function () { return late; }).call(null);\nimport { late } from "a";');
  assert.equal(found.length, 2);
  assert.ok(found.every(f => f.callPath.some(p => p.includes('<callback/IIFE>'))));
});
test('nested synchronous callbacks match the spend-budget flatMap/filter case', () => {
  const found = check('const prices = Object.freeze(Object.fromEntries(list.flatMap(p => p.ids.filter(id => !id.endsWith(`@${late}`)).map(id => [id, p]))));\nimport { late } from "a";');
  assert.equal(found.length, 1);
  assert.ok(found[0].callPath.some(p => p.includes('callback of list.flatMap')));
  assert.ok(found[0].callPath.some(p => p.includes('callback of p.ids.filter')));
});
test('unknown external calls conservatively execute function arguments, including aliases', () => {
  assert.equal(check('const cb = () => late; unknown(cb);\nimport { late } from "a";').length, 1);
});
test('transitive same-file calls use invocation order, not function declaration order', () => {
  const found = check('first();\nimport { late } from "a";\nfunction first() { second(); }\nfunction second() { return late; }');
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].callPath, ['module@1', 'first@1', 'second@3', 'read late@4']);
  assert.deepEqual(check('function f() { return late; }\nimport { late } from "a";\nf();'), []);
});
test('const arrow aliases, forwarded callbacks and default callbacks are followed', () => {
  assert.equal(check('const f = () => late; const alias = f; alias();\nimport { late } from "a";').length, 1);
  assert.equal(check('function f(cb) { g(cb); } function g(cb) { cb(); } f(() => late);\nimport { late } from "a";').length, 1);
  assert.equal(check('function f(cb = () => late) { cb(); } f();\nimport { late } from "a";').length, 1);
});
test('same-file functions that only store callbacks do not execute them', () => {
  assert.deepEqual(check('const later = []; function store(cb) { later.push(cb); } store(() => late);\nimport { late } from "a";'), []);
});
test('constructor, instance fields and nested method calls execute on new LocalClass', () => {
  const found = check('class LocalClass { field = late; constructor() { this.read(); } read() { return late; } }\nnew LocalClass();\nimport { late } from "a";');
  assert.equal(found.length, 2);
  assert.ok(found.every(f => f.callPath.some(p => p.startsWith('new LocalClass@'))));
  assert.ok(found.some(f => f.callPath.some(p => p.startsWith('read@'))));
});
test('class expressions, base constructors and static call chains execute now', () => {
  assert.equal(check('new (class { field = late; })();\nimport { late } from "a";').length, 1);
  assert.equal(check('class Base { constructor() { use(late); } } class C extends Base {} new C();\nimport { late } from "a";').length, 1);
  assert.equal(check('function f() { return late; } class C { static { f(); } }\nimport { late } from "a";').length, 1);
});
test('same-file object methods, getters and class static methods are followed', () => {
  assert.equal(check('const o = { read() { return late; } }; o.read();\nimport { late } from "a";').length, 1);
  assert.equal(check('const o = { get value() { return late; } }; use(o.value);\nimport { late } from "a";').length, 1);
  assert.equal(check('class C { static read() { return late; } } C.read();\nimport { late } from "a";').length, 1);
});
test('recursive call graphs terminate and retain reachable reads', () => {
  assert.equal(check('function f() { f(); use(late); } f();\nimport { late } from "a";').length, 1);
});
test('callback parameter shadows are respected', () => {
  assert.deepEqual(check('items.map(late => late.x);\nimport { late } from "a";'), []);
});
test('timer, promise and event callbacks are deferred, but their arguments are read', () => {
  assert.deepEqual(check('setTimeout(() => late, 1); Promise.resolve().then(() => late); emitter.on("event", () => late);\nimport { late } from "a";'), []);
  assert.equal(check('setTimeout(() => late, late);\nimport { late } from "a";').length, 1);
});
test('test registration and stored object callbacks are not initialization reads', () => {
  assert.deepEqual(check('import { it as example, describe } from "vitest"; describe("suite", () => { example("case", () => late); });\nconst rule = { evaluate: () => late };\nimport { late } from "a";'), []);
  assert.deepEqual(check('import * as t from "node:test"; t.test("case", () => late);\nimport { late } from "a";'), []);
});
test('locally defined registrar names do not hide synchronous reads', () => {
  assert.equal(check('function setTimeout(cb) { cb(); } setTimeout(() => late);\nimport { late } from "a";').length, 1);
  assert.equal(check('const o = { on(cb) { cb(); } }; o.on(() => late);\nimport { late } from "a";').length, 1);
});
test('runtime instantiation expressions are reads, type arguments are not', () => {
  const found = check('const f = late<T>;\nimport { late, T } from "a";');
  assert.deepEqual(found.map(f => f.binding), ['late']);
});
test('called defaults are checked; supplied arguments and uncalled generators are not defaults', () => {
  assert.equal(check('function f(p = late) {} f();\nimport { late } from "a";').length, 1);
  assert.deepEqual(check('function f(p = late) {} f(1); function* gen() { yield late; } gen();\nimport { late } from "a";'), []);
});
test('callbacks in invoked functions inherit the original module call path', () => {
  assert.equal(check('function f() { return items.map(() => late); } f();\nimport { late } from "a";').length, 1);
  assert.deepEqual(check('function f() { return items.map(() => late); }\nimport { late } from "a"; f();'), []);
});

test('static blocks and fields follow this-method call chains', () => {
  assert.equal(check('class C { static read() { return late; } static value = this.read(); }\nimport { late } from "a";').length, 1);
  assert.equal(check('class C { static read() { return late; } static { this.read(); } }\nimport { late } from "a";').length, 1);
});
test('parameterized test registrars defer callbacks, not all test-library functions', () => {
  assert.deepEqual(check('import { it } from "vitest"; it.each([1])("case", () => late);\nimport { late } from "a";'), []);
  assert.deepEqual(check('it.each([1])("case", () => late);\nimport { late } from "a";'), []);
  assert.equal(check('import { vi } from "vitest"; vi.hoisted(() => late);\nimport { late } from "a";').length, 1);
});
test('destructured parameters cannot alias every unresolved external callee', () => {
  assert.equal(check('function f({ x }) { external(() => late); } f({ x: 1 });\nimport { late } from "a";').length, 1);
});
