import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_POLLUTION_FIELDS } from "./lib/pollution-harness.mjs";
import { DEFAULT_MODES, MODES, fieldRunsFor, outcomeChanges, parseArgs, productReadSites, resolveTargets } from "./pollution-sweep.mjs";

test("parseArgs takes lists, explicit files, modes, fields and limits, and refuses what it cannot run", () => {
  const args = parseArgs(["--list", "memory-tenancy", "--modes", "value,getter", "--fields", "orgId,ownerId", "--batch", "--max-workers", "4"]);
  assert.deepEqual(args.lists, ["memory-tenancy"]);
  assert.deepEqual(args.modes, ["value", "getter"]);
  assert.deepEqual(args.fields, ["orgId", "ownerId"]);
  assert.equal(args.batch, true);
  assert.equal(args.maxWorkers, 4);
  assert.deepEqual(parseArgs(["--list", "x"]).modes, [...DEFAULT_MODES]);
  assert.ok(MODES.includes("value-enumerable") && !DEFAULT_MODES.includes("value-enumerable"));
  assert.deepEqual(parseArgs(["--list", "x", "--modes", "value-enumerable"]).modes, ["value-enumerable"]);
  assert.equal(parseArgs(["--list", "x"]).valueAllAtOnce, false);
  assert.equal(parseArgs(["--list", "x", "--value-all-at-once"]).valueAllAtOnce, true);
  assert.throws(() => parseArgs(["--list", "x", "--fields", "orgId,a b"]), /not a field name/u);
  assert.throws(() => parseArgs([]), /at least one --list/u);
  assert.throws(() => parseArgs(["--file", "src/a.test.ts"]), /--file needs --package/u);
  assert.throws(() => parseArgs(["--list", "x", "--modes", "proxy"]), /unknown mode proxy/u);
  assert.throws(() => parseArgs(["--list", "x", "--max-workers", "0"]), /positive integer/u);
  assert.throws(() => parseArgs(["--list", "x", "--memory-cap-mb", "12"]), /memory-cap-mb/u);
  assert.throws(() => parseArgs(["--list", "x", "--surprise"]), /unknown argument/u);
});

test("resolveTargets groups by package, leaves out live tests and refuses a missing file or list", () => {
  const lists = {
    a: { package: "packages/memory", files: ["src/contracts-guards.test.ts", "src/x.live.test.ts"] },
    b: { package: "packages/memory", files: ["src/contracts-guards.test.ts"] }
  };
  const targets = resolveTargets({ lists: ["a", "b"], files: [], package: undefined }, lists);
  assert.deepEqual([...targets], [["packages/memory", ["src/contracts-guards.test.ts"]]]);
  assert.throws(() => resolveTargets({ lists: ["nope"], files: [] }, lists), /no list named nope/u);
  assert.throws(() => resolveTargets({ lists: [], files: ["src/missing.test.ts"], package: "packages/memory" }, lists), /does not exist/u);
});

test("the named lists in scripts/pollution-sweep.lists.json all resolve to existing files", () => {
  const targets = resolveTargets({ lists: ["memory-tenancy", "core-memory", "memory-all", "core-memory-all", "core-run-context"], files: [] });
  const memory = targets.get("packages/memory") ?? [];
  const core = targets.get("packages/core") ?? [];
  assert.ok(memory.length > 100, `memory-all lists ${memory.length} files`);
  assert.ok(core.length > 40, `core-memory-all lists ${core.length} files`);
  assert.ok(![...memory, ...core].some((file) => file.endsWith(".live.test.ts")));
});

test("outcomeChanges reports a status change, a test that appears and one that disappears", () => {
  const entry = (file, name, status, message = "") => [`${file} > ${name}`, { file, name, status, message }];
  const clean = new Map([entry("a.test.ts", "keeps", "passed"), entry("a.test.ts", "breaks", "passed"), entry("a.test.ts", "gone", "passed")]);
  const polluted = new Map([entry("a.test.ts", "keeps", "passed"), entry("a.test.ts", "breaks", "failed", "TypeError"), entry("a.test.ts", "new", "failed")]);
  const changes = outcomeChanges(clean, polluted, "getter").map((change) => `${change.test}:${change.clean}->${change.polluted}`).sort();
  assert.deepEqual(changes, ["breaks:passed->failed", "gone:passed->absent", "new:absent->failed"]);
});

test("productReadSites keeps product frames only and counts tests per site", () => {
  const sites = productReadSites([
    { test: "t1", field: "orgId", site: "createMemoryScopeRef (/w/packages/memory/src/contracts.ts:256:30)" },
    { test: "t2", field: "orgId", site: "createMemoryScopeRef (/w/packages/memory/src/contracts.ts:256:30)" },
    { test: "t1", field: "orgId", site: "anonymous (/w/packages/memory/src/contracts.test.ts:10:3)" },
    { test: "t1", field: "orgId", site: "x (/w/node_modules/vitest/dist/index.js:1:1)" }
  ]);
  assert.deepEqual(sites, [{ field: "orgId", fn: "createMemoryScopeRef", site: "packages/memory/src/contracts.ts:256:30", tests: 2 }]);
});

test("value modes run one field per run by default; the other modes, and --value-all-at-once, run all fields at once", () => {
  const args = parseArgs(["--list", "x", "--fields", "orgId,tierFloor"]);
  assert.deepEqual(fieldRunsFor("value", args), [["orgId"], ["tierFloor"]]);
  assert.deepEqual(fieldRunsFor("value-enumerable", args), [["orgId"], ["tierFloor"]]);
  assert.deepEqual(fieldRunsFor("getter", args), [["orgId", "tierFloor"]]);
  assert.deepEqual(fieldRunsFor("value", { ...args, valueAllAtOnce: true }), [["orgId", "tierFloor"]]);
  const defaults = fieldRunsFor("value", parseArgs(["--list", "x"]));
  assert.deepEqual(defaults, DEFAULT_POLLUTION_FIELDS.map((field) => [field]));
  assert.deepEqual(fieldRunsFor("accessor", parseArgs(["--list", "x"])), [undefined]);
});

test("P-POLL B2.5: --values replaces the default value of a polluted field, and refuses one the run does not pollute", async () => {
  const args = parseArgs(["--list", "memory-tenancy", "--fields", "org,workspace", "--modes", "value", "--values", "{\"org\":{\"maxEvents\":0}}"]);
  assert.deepEqual({ ...args.values }, { org: { maxEvents: 0 } });
  assert.equal(Object.getPrototypeOf(args.values), null);
  assert.throws(() => parseArgs(["--list", "memory-tenancy", "--fields", "org", "--values", "{\"session\":{}}"]), /not a field this run pollutes/u);
  assert.throws(() => parseArgs(["--list", "memory-tenancy", "--values", "[1]"]), /JSON object/u);
  assert.throws(() => parseArgs(["--list", "memory-tenancy", "--values", "{\"__proto__\":{\"x\":1}}"]), /not a field this run pollutes/u);
  const { installPollution } = await import("./lib/pollution-harness.mjs");
  const restore = installPollution({ mode: "value", fields: ["org"], values: { org: { maxEvents: 0 } } });
  try { assert.deepEqual({}.org, { maxEvents: 0 }); } finally { restore(); }
  assert.equal({}.org, undefined);
});

test("P-POLL B2.5: value-enumerable is traced, and its traced property behaves as the data property a JSON merge writes", async () => {
  const { TRACED_MODES } = await import("./pollution-sweep.mjs");
  assert.ok(TRACED_MODES.has("value-enumerable") && TRACED_MODES.has("accessor") && TRACED_MODES.has("getter"));
  const { installPollution } = await import("./lib/pollution-harness.mjs");
  const reads = [];
  const restore = installPollution({ mode: "value", enumerable: true, traced: true, fields: ["orgId"], values: { orgId: "acme" }, onRead: (read) => reads.push(read) });
  let seen;
  try {
    const target = {};
    const keys = [];
    for (const key in target) keys.push(key);
    const read = target.orgId;
    target.orgId = "own";
    seen = { keys, read, own: Object.hasOwn(target, "orgId") && target.orgId, spread: Object.keys({ ...{} }), frozen: (() => { try { Object.freeze({}).orgId = "x"; return "no throw"; } catch { return "throws"; } })() };
  } finally { restore(); }
  assert.deepEqual(seen, { keys: ["orgId"], read: "acme", own: "own", spread: [], frozen: "throws" });
  assert.ok(reads.length >= 1 && reads.every((entry) => entry.field === "orgId"));
});

test("P-POLL B2.5: the harness self-test is left out of list runs", async () => {
  const { NOT_SWEPT } = await import("./pollution-sweep.mjs");
  assert.deepEqual(NOT_SWEPT, ["src/pollution-harness.test.ts"]);
  const targets = resolveTargets({ lists: ["memory-all"], files: [] });
  assert.ok(![...targets.get("packages/memory") ?? []].includes("src/pollution-harness.test.ts"));
});
