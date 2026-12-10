// Which new members break callers: a required member of an object a caller writes (an interface, an
// object type, a parameter's inline type) does; one of an object a caller receives does not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiReport } from "../test-fixtures.mjs";
import { diffReports, opensInputPosition } from "./api-diff.mjs";
import { parseReport } from "./api-report-model.mjs";

const added = (before, after) => {
  const parse = (code) => parseReport(apiReport("@omega/demo", [`// @public\n${code}`]));
  return diffReports(parse(before), parse(after)).map((f) => `${f.change} ${f.item}`);
};
const withMember = (header, tail, member) => [`${header}\n    readonly url: string;\n${tail}`, `${header}\n    readonly url: string;\n    ${member}\n${tail}`];

test("a body opened in a parameter or a type parameter is input; a return type or a value is output", () => {
  const input = [
    "export function connect(options: {",
    "export declare function connect(url: string, options: {",
    "export const run: (options: {",
    "export function pick<T extends {",
    "export function on(listener: (event: {",
    "export function f(cb: () => {"
  ];
  const output = [
    "export function describe(): {",
    "export function describe(options: Options): Promise<{",
    "export const settings: {",
    "export const make: () => {",
    "export class Thing {",
    "export namespace Things {",
    "export function label(): \"(\" | {"
  ];
  for (const header of input) assert.equal(opensInputPosition(header), true, header);
  for (const header of output) assert.equal(opensInputPosition(header), false, header);
});

test("a new required member breaks a parameter's inline type, not a return type's", () => {
  assert.deepEqual(added(...withMember("export function connect(options: {", "}): void;", "readonly region: string;")), ["added-required connect.region"]);
  assert.deepEqual(added(...withMember("export function connect(options: {", "}): void;", "readonly region?: string;")), ["added connect.region"]);
  assert.deepEqual(added(...withMember("export const run: (options: {", "}) => void;", "readonly region: string;")), ["added-required run.region"]);
  assert.deepEqual(added(...withMember("export function describe(): {", "};", "readonly region: string;")), ["added describe.region"]);
  assert.deepEqual(added(...withMember("export const settings: {", "};", "readonly region: string;")), ["added settings.region"]);
  assert.deepEqual(added(...withMember("export interface Options {", "}", "readonly region: string;")), ["added-required Options.region"]);
  assert.deepEqual(added(...withMember("export type Options = {", "};", "readonly region: string;")), ["added-required Options.region"]);
});

test("a member removed or changed breaks in either position", () => {
  const [before, after] = withMember("export function describe(): {", "};", "readonly region: string;");
  assert.deepEqual(added(after, before), ["removed describe.region"]);
  assert.deepEqual(added(before, before.replace("readonly url: string;", "readonly url: URL;")), ["changed describe.url"]);
});

// A name can change form inside one report: API Extractor writes `function createThing_2` and
// `export { createThing_2 as createThing }` when two declarations share a name. The declaration a
// name reaches is compared across the change, in both directions (fix round 2, finding A4).
const report = (...statements) => parseReport(apiReport("@omega/demo", statements));
const findings = (before, after) => diffReports(before, after).map((f) => `${f.change} ${f.item}`).sort();
const declared = (signature) => `// @public\nexport function createThing(${signature}): Thing;`;
const aliased = (signature, local = "createThing_2") => [`// @public\nfunction ${local}(${signature}): Thing;`, `export { ${local} as createThing }`];

test("an exported declaration that becomes an alias of a changed declaration is changed, both ways", () => {
  const before = report(declared("options: ThingOptions"));
  const after = report(...aliased("options: number"));
  assert.deepEqual(findings(before, after), ["changed createThing"]);
  assert.match(diffReports(before, after)[0].detail, /declared here, now an alias of createThing_2/);
  assert.deepEqual(findings(after, before), ["changed createThing"]);
});

test("a form change that keeps the declaration is no change: an alias, a renumbered alias, export by name", () => {
  const plain = report(declared("options: ThingOptions"));
  assert.deepEqual(findings(plain, report(...aliased("options: ThingOptions"))), []);
  assert.deepEqual(findings(report(...aliased("options: ThingOptions")), report(...aliased("options: ThingOptions", "createThing_3"))), []);
  assert.deepEqual(findings(plain, report("// @public\nfunction createThing(options: ThingOptions): Thing;", "export { createThing }")), []);
  assert.deepEqual(findings(report(...aliased("options: ThingOptions")), report(...aliased("options: number", "createThing_3"))), ["changed createThing"]);
});

test("a member change behind an alias is found and named by the exported name", () => {
  const before = report("// @public\nexport interface Options {\n    readonly url: string;\n}");
  const after = report("// @public\ninterface Options_2 {\n    readonly url: string;\n    readonly region: string;\n}", "export { Options_2 as Options }");
  assert.deepEqual(findings(before, after), ["added-required Options.region"]);
});

test("a forward cannot be followed without the other reports, so a declaration that becomes one is changed", () => {
  const after = report("import { createThing } from '@omega/demo/lab';", "export { createThing }");
  const [finding] = diffReports(report(declared("options: ThingOptions")), after);
  assert.equal(`${finding.change} ${finding.item}`, "changed createThing");
  assert.match(finding.detail, /cannot be found, so it cannot be compared/);
});

test("a new abstract member of an abstract class breaks every subclass; an optional or concrete one does not", () => {
  const base = (...members) => report(`// @public\nexport abstract class Base {\n    abstract run(): void;\n${members.map((m) => `    ${m}\n`).join("")}}`);
  assert.deepEqual(findings(base(), base("abstract stop(): void;")), ["added-required Base.stop"]);
  assert.deepEqual(findings(base(), base("protected abstract stop(): void;")), ["added-required Base.stop"]);
  assert.deepEqual(findings(base(), base("abstract readonly name: string;")), ["added-required Base.name"]);
  assert.deepEqual(findings(base(), base("abstract stop?(): void;")), ["added Base.stop"]);
  assert.deepEqual(findings(base(), base("stop(): void;")), ["added Base.stop"]);
  const plainClass = (...members) => report(`// @public\nexport class Box {\n    open(): void;\n${members.map((m) => `    ${m}\n`).join("")}}`);
  assert.deepEqual(findings(plainClass(), plainClass("close(): void;")), ["added Box.close"]);
});
