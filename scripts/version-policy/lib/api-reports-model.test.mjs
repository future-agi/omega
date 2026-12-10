import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEMO_ROOT_REPORT, apiReport } from "../test-fixtures.mjs";
import { diffReports, isBreaking } from "./api-diff.mjs";
import { exportedNames, memberKey, parseReport } from "./api-report-model.mjs";
import { REPO_ROOT } from "./policy.mjs";
import { computeFloors, itemTier, requiredBumpFor } from "./stability.mjs";

const changes = (before, after) => diffReports(parseReport(before), parseReport(after)).map((f) => `${f.change} ${f.item}`).sort();
const demo = (statements) => apiReport("@omega/demo", statements);

test("a report parses into declarations, members, tags, imports and forwards", () => {
  const report = parseReport(apiReport("@omega/demo", [
    "import { Base } from '@omega/other';\nimport { Helper as H } from '@omega/other/sub';",
    "// @public\nexport function createThing(options: ThingOptions): Thing;",
    "// @public (undocumented)\nexport interface Thing extends Base {\n    readonly id: string;\n    // @deprecated (undocumented)\n    readonly legacyName?: string;\n    run(input: {\n        text: string;\n    }): Promise<string>;\n}",
    "export { H }",
    "export * from \"@omega/other/more\";",
    "// @public (undocumented)\ninterface Hidden {\n    x: number;\n}"
  ]));
  assert.deepEqual([...exportedNames(report)].sort(), ["H", "Thing", "createThing"]);
  assert.equal(report.imports.get("H").name, "Helper");
  assert.deepEqual(report.reexports.get("H"), { local: "Helper", from: "@omega/other/sub" });
  assert.deepEqual(report.starExports, ["@omega/other/more"]);
  const thing = report.declarations.get("Thing");
  // Restated in round 5 (finding F1): a literal a member spells out is read as members of that
  // member, so `run`'s parameter has its own `run.text` instead of being text inside `run`.
  assert.deepEqual([...thing.body.members.keys()], ["id", "legacyName", "run", "run.text"]);
  assert.equal(thing.body.members.get("legacyName").optional, true);
  assert.ok(thing.body.members.get("legacyName").tags.has("@deprecated"));
  assert.equal(thing.body.members.get("run").code, "run(input: {\n}): Promise<string>;", "a multi-line member keeps its own lines");
  assert.equal(thing.body.members.get("run.text").code, "text: string;");
  assert.equal(thing.body.members.get("run.text").owner, "run");
  assert.equal(report.declarations.get("Hidden").exported, false);
});

test("member keys cover modifiers, quoted names, index and call signatures", () => {
  // Restated in round 5 (finding A4): a static member is `(name:static)`, apart from an instance member of the name.
  assert.deepEqual(memberKey("readonly static id: string;"), { key: "(id:static)", optional: false });
  assert.deepEqual(memberKey("\"content-type\"?: string;"), { key: "content-type", optional: true });
  assert.deepEqual(memberKey("[key: string]: unknown;"), { key: "[index string]", optional: false });
  assert.deepEqual(memberKey("(input: string): void;"), { key: "()", optional: false });
  assert.deepEqual(memberKey("constructor(options?: X);"), { key: "constructor", optional: false });
});

test("documentation-only changes are not API changes", () => {
  const documented = DEMO_ROOT_REPORT.replace("// @public (undocumented)\nexport interface Thing", "// @public\nexport interface Thing");
  assert.deepEqual(changes(DEMO_ROOT_REPORT, documented), []);
});

test("removals, signature changes and new required members are breaking; optional additions are not", () => {
  const before = demo(["// @public\nexport interface Options {\n    readonly a: string;\n    readonly b?: number;\n}", "// @public\nexport function f(x: string): void;", "// @public\nexport const K: 1;"]);
  const after = demo(["// @public\nexport interface Options {\n    readonly a: string;\n    readonly c?: boolean;\n    readonly d: string;\n}", "// @public\nexport function f(x: string, y: number): void;", "// @public\nexport function g(): void;"]);
  assert.deepEqual(changes(before, after), ["added Options.c", "added g", "added-required Options.d", "changed f", "removed K", "removed Options.b"]);
  for (const change of ["removed", "changed", "added-required"]) assert.equal(isBreaking(change), true);
  for (const change of ["added", "deprecated", "undeprecated"]) assert.equal(isBreaking(change), false);
});

test("a deprecation is its own finding, and a new class method is an addition", () => {
  const before = demo(["// @public\nexport class Box {\n    open(): void;\n}", "// @public\nexport function old(): void;"]);
  const after = demo(["// @public\nexport class Box {\n    open(): void;\n    close(): void;\n}", "// @public @deprecated\nexport function old(): void;"]);
  assert.deepEqual(changes(before, after), ["added Box.close", "deprecated old"]);
});

test("forwarded names: a dropped re-export or star export is removed, a retargeted one changed", () => {
  const before = demo(["import { a } from '@omega/x';\nimport { b } from '@omega/x';", "export { a }", "export { b }", "export * from \"@omega/y\";"]);
  const after = demo(["import { a } from '@omega/z';", "export { a }"]);
  assert.deepEqual(changes(before, after), ["changed a", "removed * from @omega/y", "removed b"]);
});

test("an entry point that appears or disappears adds or removes every exported item", () => {
  const report = parseReport(demo(["// @public\nexport function f(): void;", "// @public\ninterface Inner {\n    x: number;\n}"]));
  assert.deepEqual(diffReports(null, report).map((f) => `${f.change} ${f.item}`), ["added f"]);
  assert.deepEqual(diffReports(report, null).map((f) => `${f.change} ${f.item}`), ["removed f"]);
});

test("floors: what a stable entry imports from another entry is stable there, transitively", () => {
  const sdk = parseReport(apiReport("@omega/sdk", ["import { Agent } from '@omega/core';", "export { Agent }"]));
  const core = parseReport(apiReport("@omega/core", [
    "// @public\nexport interface Agent {\n    readonly spec: AgentSpec;\n}",
    "// @public\nexport interface AgentSpec {\n    readonly model: ModelName;\n}",
    "// @public\nexport type ModelName = string;",
    "// @public\nexport function unrelated(): void;"
  ]));
  const reports = new Map([
    ["@omega/sdk|.", { package: "@omega/sdk", entry: ".", tier: "stable", report: sdk }],
    ["@omega/core|.", { package: "@omega/core", entry: ".", tier: "experimental", report: core }]
  ]);
  const floors = computeFloors(reports);
  const tierOf = (name) => itemTier("experimental", floors.get("@omega/core|."), name);
  assert.deepEqual(["Agent", "AgentSpec", "ModelName", "unrelated"].map(tierOf), ["stable", "stable", "stable", "experimental"]);
});

test("floors: an export * from a stable entry floors the whole source entry", () => {
  const facade = parseReport(apiReport("@omega/sdk", ["export * from \"@omega/core/testing\";"]));
  const testing = parseReport(apiReport("@omega/core", ["// @public\nexport function fakeModel(): void;"]));
  const floors = computeFloors(new Map([
    ["@omega/sdk|.", { package: "@omega/sdk", entry: ".", tier: "evolving", report: facade }],
    ["@omega/core|./testing", { package: "@omega/core", entry: "./testing", tier: "experimental", report: testing }]
  ]));
  assert.equal(itemTier("experimental", floors.get("@omega/core|./testing"), "fakeModel"), "evolving");
});

test("the bump a finding needs depends on its tier", () => {
  assert.equal(requiredBumpFor("removed", "stable"), "major");
  assert.equal(requiredBumpFor("changed", "stable"), "major");
  assert.equal(requiredBumpFor("added-required", "stable"), "major");
  assert.equal(requiredBumpFor("changed", "stable", { compatible: true }), "minor");
  assert.equal(requiredBumpFor("removed", "evolving"), "minor");
  assert.equal(requiredBumpFor("removed", "experimental"), "minor");
  assert.equal(requiredBumpFor("added", "stable"), "minor");
  assert.equal(requiredBumpFor("deprecated", "stable"), "minor");
});

test("every committed report parses, and the SDK report exports the pinned SDK surface", () => {
  const reportsRoot = path.join(REPO_ROOT, "api-reports");
  let files = 0;
  for (const directory of readdirSync(reportsRoot, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const name of readdirSync(path.join(reportsRoot, directory.name)).filter((n) => n.endsWith(".api.md"))) {
      const report = parseReport(readFileSync(path.join(reportsRoot, directory.name, name), "utf8"));
      assert.ok(report.declarations.size + report.reexports.size + report.starExports.length > 0, `${directory.name}/${name} is empty`);
      files += 1;
    }
  }
  assert.ok(files >= 100, `expected the 100+ committed reports, found ${files}`);
  const surface = readFileSync(path.join(REPO_ROOT, "packages/sdk/src/surface.ts"), "utf8");
  const list = /PUBLIC_SDK_VALUE_EXPORTS\s*=\s*\[([\s\S]*?)\]/.exec(surface);
  assert.ok(list, "packages/sdk/src/surface.ts still declares PUBLIC_SDK_VALUE_EXPORTS");
  const pinned = [...list[1].matchAll(/"([A-Za-z_$][\w$]*)"/g)].map((m) => m[1]);
  assert.ok(pinned.length >= 11, `the list reads as ${pinned.length} names; the authoring API has 11`);
  const sdk = exportedNames(parseReport(readFileSync(path.join(reportsRoot, "sdk/index.api.md"), "utf8")));
  for (const name of pinned) assert.ok(sdk.has(name), `the SDK report does not export ${name}`);
});

test("a statement the model does not know fails the parse instead of vanishing from the gate", () => {
  for (const statement of ["export as namespace OmegaDemo;", "declare global {\n    interface Window {\n        omega: unknown;\n    }\n}", "export import Things = Demo.Things;"]) {
    assert.throws(() => parseReport(demo(["// @public\nexport const K: 1;", statement])), /unrecognised statement in the API report/, statement);
  }
});

test("export default and export = are exported names whose target is compared", () => {
  const withDefault = (target) => demo(["// @public\ndeclare function makeThing(label: string): string;", "// @public\ndeclare function makeOther(label: number): string;", `export default ${target};`]);
  const report = parseReport(withDefault("makeThing"));
  assert.deepEqual([...exportedNames(report)], ["default"]);
  assert.deepEqual(report.reexports.get("default"), { local: "makeThing", from: null });
  assert.deepEqual(changes(withDefault("makeThing"), withDefault("makeOther")), ["changed default"]);
  assert.deepEqual(changes(demo(["// @public\nexport const K: 1;"]), withDefault("makeThing")), ["added default", "removed K"]);
  assert.deepEqual(changes(withDefault("makeThing"), demo(["// @public\nexport const K: 1;"])), ["added K", "removed default"]);
  assert.deepEqual(parseReport(demo(["// @public\ndeclare const settings: { a: 1 };", "export = settings;"])).reexports.get("export="), { local: "settings", from: null });
});
