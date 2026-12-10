// Tests for the import codemod. Run: node --test scripts/codemods/examples-use-testing-api.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  TARGET,
  assertSafeRewrite,
  citationReport,
  clauseNames,
  coverageReport,
  declarations,
  main,
  planCodemod,
  rewriteText
} from "./examples-use-testing-api.mjs";

const SCRIPT = fileURLToPath(new URL("./examples-use-testing-api.mjs", import.meta.url));
const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A small repository with every case the codemod distinguishes. */
function fixtureRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "codemod-testing-api-"));
  roots.push(root);
  const files = {
    "examples/cookbook/_shared/model.mjs": [
      "/**",
      " * Models for the cookbooks.",
      " */",
      "",
      'import { createProviderFromModel } from "@omega/core";',
      "",
      "/** A model that plays back a script. */",
      "export function scriptedModel({ turns }) {",
      "  return { turns };",
      "}",
      "",
      "/** The key variable each prefix reads. */",
      'export const LIVE_KEY_ENV = Object.freeze({ openai: "OPENAI_API_KEY" });',
      "",
      "function liveEnv(env = process.env) {",
      "  return env;",
      "}",
      ""
    ],
    "examples/cookbook/_shared/fixtures.mjs": ["export function isMain() { return false; }", "export async function startFakeOpenAIServer() {}", ""],
    "examples/cookbook/01-demo/index.mjs": [
      'import { runAgent } from "@omega/core";',
      'import { isMain } from "../_shared/fixtures.mjs";',
      "import {",
      "  lastToolOutputs,",
      "  liveOrScripted",
      '} from "../_shared/model.mjs";',
      'import { startFakeOpenAIServer } from "../_shared/fixtures.mjs";',
      "",
      "export const model = liveOrScripted({ scripted: { turns: ['x'] } });",
      ""
    ],
    "examples/cookbook/02-keys/index.mjs": ['import { LIVE_KEY_ENV, scriptedModel } from "../_shared/model.mjs";', ""],
    "examples/docs/_shared/replay-fetch.ts": ["export function withReplay() {}", ""],
    "examples/docs/_shared/wire-builders.ts": ["export function replyExchange() {}", ""],
    "examples/docs/_shared/no-network.ts": ["export class NetworkBlockedError extends Error {}", ""],
    "examples/docs/_fixtures/ignored.ts": ['import { withReplay } from "../_shared/replay-fetch.ts";', ""],
    "examples/docs/how-to/a/names.test.ts": [
      'import { withReplay } from "../../_shared/replay-fetch.ts";',
      'await withReplay("openai/tool-call", async () => 1);',
      ""
    ],
    "examples/docs/how-to/a/named-const.test.ts": [
      'import { withReplay as replay } from "../../_shared/replay-fetch.ts";',
      'const FIXTURE = "openai/tool-call";',
      "await replay(FIXTURE, async () => 1);",
      ""
    ],
    "examples/docs/how-to/a/objects.test.ts": [
      'import { withReplay, type ReplayFixture } from "../../_shared/replay-fetch.ts";',
      'import { replyExchange } from "../../_shared/wire-builders.ts";',
      'import "../../_shared/no-network.ts";',
      'import { NetworkBlockedError } from "../../_shared/no-network.ts";',
      'const fixture: ReplayFixture = { exchanges: [replyExchange("openai:gpt-4o-mini", { text: "hi" })] };',
      "await withReplay(fixture, async () => NetworkBlockedError);",
      ""
    ],
    "examples/docs/how-to/a/azure.test.ts": ['import { replyExchange } from "../../_shared/wire-builders.ts";', 'replyExchange("azure:my-gpt-4o", { text: "hi" });', ""],
    "examples/docs/how-to/a/every-vendor.test.ts": [
      'import { MODELS, type ModelVendor } from "../../_shared/models.ts";',
      'import { replyExchange } from "../../_shared/wire-builders.ts";',
      'for (const vendor of (Object.keys(MODELS) as ModelVendor[])) replyExchange(MODELS[vendor], { text: "hi" });',
      ""
    ],
    "examples/docs/how-to/a/steps.ts": [
      'import { withReplay, type ReplayFixture } from "../../_shared/replay-fetch.ts";',
      'export const STEPS: Record<string, readonly [ReplayFixture | string, () => Promise<unknown>]> = { "2": ["openai/tool-call", async () => 2] };',
      "const [fixture, run] = STEPS[2]!;",
      "await withReplay(fixture, run);",
      ""
    ],
    "examples/docs/how-to/a/dynamic.ts": ['const cookbook = await import(new URL("../../../cookbook/_shared/model.mjs", import.meta.url).href);', ""],
    "examples/docs/how-to/multi-agent/hma1/routed-replay.ts": ['import { withReplay } from "../../../_shared/replay-fetch.ts";', "export function withRoutedReplay() {}", ""],
    "examples/docs/how-to/multi-agent/hma1/team.test.ts": ['import { withRoutedReplay, lastUserText } from "./routed-replay.ts";', ""],
    "examples/docs/how-to/multi-agent/hma1/routed-replay.test.ts": ['import { lastUserText, withRoutedReplay } from "./routed-replay.ts";', ""],
    "examples/docs/how-to/other/cross.test.ts": ['import { type Responder, withRoutedReplay } from "../multi-agent/hma1/routed-replay.ts";', ""],
    "examples/docs/_templates/template.test.ts": ['export { withReplay } from "../_shared/replay-fetch.ts";', ""],
    "docs/public-docs/page.md": [
      "# Page",
      "",
      "<!-- include: examples/cookbook/01-demo/index.mjs#L1-L6 -->",
      "```js",
      'import { runAgent } from "@omega/core";',
      'import { isMain } from "../_shared/fixtures.mjs";',
      "import {",
      "  lastToolOutputs,",
      "  liveOrScripted",
      '} from "../_shared/model.mjs";',
      "```",
      "",
      "Copy this:",
      "",
      "```js",
      'import { scriptedModel } from "../_shared/model.mjs";',
      "```",
      "",
      "The scripted model: `examples/cookbook/_shared/model.mjs:7-10`. The key table: `examples/cookbook/_shared/model.mjs:12-13`. The header: `examples/cookbook/_shared/model.mjs:1-3`.",
      ""
    ],
    "skills/demo/SKILL.md": ["```ts", 'import { withReplay } from "../../_shared/replay-fetch.ts";', "```", ""],
    "packages/core/src/testing.ts": ["/**", " * Test doubles.", " */", 'export { scriptedModel } from "./testing/scripted-model.js";', ""],
    "packages/core/src/testing/scripted-model.ts": [
      "/** Doubles. */",
      'import type { ModelProvider } from "../types.js";',
      "",
      "/**",
      " * A model that plays back scripted turns.",
      " */",
      "export function scriptedModel(options: unknown): ModelProvider {",
      "  return options as ModelProvider;",
      "}",
      "",
      "/** Another. */",
      "export function functionModel(): void {}",
      ""
    ]
  };
  for (const [file, lines] of Object.entries(files)) {
    mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(root, file), lines.join("\n"));
  }
  return root;
}

const read = (root, file) => readFileSync(path.join(root, file), "utf8");
const silent = { write() {} };

test("clauseNames reads named, type, aliased, default and namespace imports", () => {
  assert.deepEqual(clauseNames("{ a, type B, c as d }"), ["a", "B", "c"]);
  assert.deepEqual(clauseNames("{\n  a,\n  b\n}"), ["a", "b"]);
  assert.deepEqual(clauseNames("x"), ["default"]);
  assert.deepEqual(clauseNames("* as m"), ["*"]);
  assert.deepEqual(clauseNames("x, { y }"), ["y", "default"]);
});

test("a dry run plans the rewrite, writes nothing, and exits 1 while changes are pending", () => {
  const root = fixtureRepo();
  const before = read(root, "examples/cookbook/01-demo/index.mjs");
  assert.equal(main(["--root", root], silent), 1);
  assert.equal(read(root, "examples/cookbook/01-demo/index.mjs"), before);
  const plan = planCodemod({ root });
  const rewritten = plan.rewritten.map((entry) => `${entry.file}:${entry.line}`).sort();
  assert.deepEqual(rewritten, [
    "docs/public-docs/page.md:16",
    "examples/cookbook/01-demo/index.mjs:6",
    "examples/cookbook/01-demo/index.mjs:7",
    "examples/docs/_templates/template.test.ts:1",
    "examples/docs/how-to/a/objects.test.ts:1",
    "examples/docs/how-to/a/objects.test.ts:2",
    "examples/docs/how-to/multi-agent/hma1/team.test.ts:1",
    "examples/docs/how-to/other/cross.test.ts:1",
    "skills/demo/SKILL.md:2"
  ]);
});

test("every leave rule is reported, and nothing it names is touched", () => {
  const root = fixtureRepo();
  const plan = planCodemod({ root });
  const left = plan.left.map((entry) => `${entry.rule} ${entry.file}:${entry.line}`).sort();
  assert.deepEqual(left, [
    "L1 examples/cookbook/01-demo/index.mjs:2",
    "L1 examples/cookbook/02-keys/index.mjs:1",
    "L2 examples/docs/how-to/a/named-const.test.ts:1",
    "L2 examples/docs/how-to/a/names.test.ts:1",
    "L2 examples/docs/how-to/a/steps.ts:1",
    "L3 examples/docs/how-to/a/azure.test.ts:1",
    "L3 examples/docs/how-to/a/every-vendor.test.ts:2",
    "L4 examples/docs/how-to/a/objects.test.ts:4",
    "L5 examples/docs/how-to/a/objects.test.ts:3",
    "L6 examples/docs/how-to/a/dynamic.ts:1",
    "L7 examples/docs/how-to/multi-agent/hma1/routed-replay.test.ts:1"
  ]);
  assert.match(plan.left.find((entry) => entry.rule === "L2" && entry.file.endsWith("steps.ts")).reason, /fixture names/);
  assert.match(plan.left.find((entry) => entry.rule === "L7").reason, /tests routed-replay\.ts itself/);
  assert.match(plan.left.find((entry) => entry.rule === "L1" && entry.file.includes("02-keys")).reason, /LIVE_KEY_ENV did not move/);
  assert.equal(plan.files.some((entry) => entry.file.startsWith("examples/docs/_fixtures/")), false, "_fixtures/ is not scanned");
  assert.equal(plan.files.some((entry) => entry.file === "examples/docs/how-to/multi-agent/hma1/routed-replay.ts"), false, "a moved module is not rewritten");
});

test("--write changes only the specifiers, keeps every line count, and a second run is a no-op", () => {
  const root = fixtureRepo();
  const before = read(root, "examples/cookbook/01-demo/index.mjs");
  assert.equal(main(["--root", root, "--write"], silent), 0);
  const after = read(root, "examples/cookbook/01-demo/index.mjs");
  assert.equal(after.split("\n").length, before.split("\n").length);
  assert.deepEqual(after.split("\n").slice(0, 7), [
    'import { runAgent } from "@omega/core";',
    'import { isMain } from "../_shared/fixtures.mjs";',
    "import {",
    "  lastToolOutputs,",
    "  liveOrScripted",
    `} from "${TARGET}";`,
    `import { startFakeOpenAIServer } from "${TARGET}";`
  ]);
  const page = read(root, "docs/public-docs/page.md").split("\n");
  assert.equal(page[9], '} from "../_shared/model.mjs";', "a fence under an include marker is left for docs:sync-snippets");
  assert.equal(page[15], `import { scriptedModel } from "${TARGET}";`);
  assert.equal(read(root, "skills/demo/SKILL.md").split("\n")[1], `import { withReplay } from "${TARGET}";`);
  assert.equal(read(root, "examples/docs/how-to/other/cross.test.ts").split("\n")[0], `import { type Responder, withRoutedReplay } from "${TARGET}";`);
  assert.equal(main(["--root", root], silent), 0, "nothing is left to rewrite");
  assert.equal(planCodemod({ root }).rewritten.length, 0);
});

test("--scope cookbook reads only the cookbook", () => {
  const root = fixtureRepo();
  const plan = planCodemod({ root, scope: "cookbook" });
  assert.ok(plan.files.length > 0);
  assert.ok(plan.files.every((entry) => entry.file.startsWith("examples/cookbook/")));
  assert.equal(main(["--root", root, "--scope", "nope"], silent), 2);
});

test("--citations maps each reference into a moved module to the declaration's range in core", () => {
  const root = fixtureRepo();
  const references = citationReport(root);
  const scripted = references.find((entry) => entry.raw === "examples/cookbook/_shared/model.mjs:7-10");
  assert.deepEqual(scripted.covers, [
    { name: "scriptedModel", exported: true, old: "examples/cookbook/_shared/model.mjs:7-10", core: "packages/core/src/testing/scripted-model.ts:4-9" }
  ]);
  const keys = references.find((entry) => entry.raw === "examples/cookbook/_shared/model.mjs:12-13");
  assert.deepEqual(keys.covers.map((entry) => [entry.name, entry.core]), [["LIVE_KEY_ENV", null]]);
  const header = references.find((entry) => entry.raw === "examples/cookbook/_shared/model.mjs:1-3");
  assert.deepEqual(header.covers, [{ name: "(module comment)", exported: false, old: "examples/cookbook/_shared/model.mjs:1-3", core: "packages/core/src/testing.ts:1-3" }]);
  assert.equal(references.some((entry) => entry.kind === "include"), false, "the include marker points at a recipe, not a moved module");
});

test("--coverage lists the references whose range covers a rewritten line", () => {
  const root = fixtureRepo();
  const coverage = coverageReport(planCodemod({ root }), root);
  assert.deepEqual(coverage["docs/public-docs/page.md"], [
    { kind: "include", line: 3, raw: "<!-- include: examples/cookbook/01-demo/index.mjs#L1-L6 -->", rewrittenLines: [6] }
  ]);
});

test("--report writes the plan, the citations and the coverage as JSON", () => {
  const root = fixtureRepo();
  const out = path.join(root, "report.json");
  const run = spawnSync(process.execPath, [SCRIPT, "--root", root, "--report", out, "--citations", "--coverage"], { encoding: "utf8" });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /9 statement\(s\) in 7 file\(s\) to rewrite to @omega\/core\/testing; left on the module: /);
  const report = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(report.counts.rewritten, 9);
  assert.equal(report.citations.length, 3);
  assert.ok(report.coverage["docs/public-docs/page.md"]);
});

test("the self-checks refuse a rewrite that moves lines or changes more than a specifier", () => {
  assert.throws(() => assertSafeRewrite("f", 'import { a } from "./x.mjs";\n', `import { a }\nfrom "${TARGET}";\n`), /changed the line count/);
  assert.throws(() => assertSafeRewrite("f", 'import { a } from "./x.mjs";', `import { b } from "${TARGET}";`), /changed more than the import specifier/);
  assert.doesNotThrow(() => assertSafeRewrite("f", 'import { a } from "./x.mjs";', `import { a } from "${TARGET}";`));
});

test("rewriteText keeps the quote style and leaves other modules alone", () => {
  const result = rewriteText("import { scriptedModel } from '../_shared/model.mjs';\nimport { x } from './other.mjs';\n", "examples/cookbook/01-demo");
  assert.equal(result.text, `import { scriptedModel } from '${TARGET}';\nimport { x } from './other.mjs';\n`);
});

test("declarations spans a declaration from its doc comment to the line before the next top-level statement", () => {
  const lines = ["/** A. */", "export function a() {", "  return 1;", "}", "", "// B", "const b = 2;", "export interface C {", "  readonly c: string;", "}"];
  assert.deepEqual(declarations(lines), [
    { name: "a", exported: true, start: 1, end: 4 },
    { name: "b", exported: false, start: 7, end: 7 },
    { name: "C", exported: true, start: 8, end: 10 }
  ]);
});

test("a dry run over this repository passes its own self-checks and has nothing left to rewrite", () => {
  const plan = planCodemod({ scope: "all" });
  for (const entry of plan.rewritten) assert.ok(entry.names.length > 0, `${entry.file}:${entry.line}`);
  assert.ok(plan.counts.filesScanned > 1000);
  // What stays on the shims stays on purpose and is reported with its rule, so --write here changes nothing.
  assert.deepEqual(plan.rewritten.map((entry) => `${entry.file}:${entry.line}`), []);
  const left = (file) => plan.left.filter((entry) => entry.file === file).map((entry) => entry.rule);
  assert.deepEqual(left("examples/docs/get-started/hello.test.ts"), ["L2", "L3"]);
  assert.deepEqual(left("examples/docs/_templates/tutorial/checkpoint.ts"), ["L2"]);
  assert.deepEqual(left("examples/docs/how-to/multi-agent/hma1/routed-replay.test.ts"), ["L7"]);
});
