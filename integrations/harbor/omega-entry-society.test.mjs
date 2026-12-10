import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The entry's team flags (--profile society with --society-integrator, --society-parts-file, --society-parts-sha256,
// --society-width and --society-seats) and the team fields of its result. Two kinds of deploy folder:
//   - stub: a fake harness that records the profile and task it is given and returns a set result, so each flag, each
//     refusal and the result's fields are checked with no model call;
//   - team: the real built harness (packages/agent-harness/dist) and a scripted model, so a team of three given parts runs
//     through createHarnessAgent at a width of three on three seats, once per integrator mode.
// The entry always runs in a child process, with no inherited keys and no network. Every name below is made up.

const repoFile = (path) => pathToFileURL(fileURLToPath(new URL(`../../${path}`, import.meta.url))).href;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const WIRING = ["integratorMode", "integratorRan", "integratorVerifyCalls", "integratorRewriteCalls", "integratorVerified",
  "integratorChecksRun", "memberConflict", "memberConflictPaths"];
const PARTS = [
  { goal: "Write notes/alpha.txt with the alpha notes" },
  { goal: "Write notes/beta.txt with the beta notes" },
  { goal: "Write notes/gamma.txt with the gamma notes" }
];
const USAGE_ERROR = { status: "failed", errorClass: "usage_error" };

function folder(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function coreStub(dir, body) {
  const core = join(dir, "node_modules/@omega/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(core, "index.js"), `
    export const createRetryingModelProvider = (provider) => provider;
    export const modelRetryEnabled = () => true;
    export const withVendorToolChoiceNoneRecovery = (_vendor, provider) => provider;
    export const withRefusedRetry = (options) => options;
    export async function connectOmegaMcpServers() { throw new Error("no MCP in these tests"); }
    export { modelContextWindow, redactSecretsInText } from ${JSON.stringify(repoFile("packages/core/dist/index.js"))};
    ${body}
  `);
}

function deployFolder(t, distBody, coreBody) {
  const dir = folder(t, "omega-harbor-society-");
  const entry = join(dir, "omega-entry.mjs");
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), entry);
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "dist/index.js"), distBody);
  coreStub(dir, coreBody);
  const instruction = join(dir, "instruction.txt");
  writeFileSync(instruction, "Write the three notes.\n", "utf8");
  return { dir, entry, instruction, result: join(dir, "result.json"), capture: join(dir, "capture.json") };
}

/** The stub deploy folder: the harness's profiles and roster, and an agent that records what it is given. */
function stub(t) {
  const deploy = deployFolder(t, `
    import { writeFileSync } from "node:fs";
    export function societySeatRoster(n) {
      return Array.from({ length: n }, (_, index) => ({ id: "harness:member-" + String(index + 1).padStart(2, "0") }));
    }
    const SOCIETIES = { full: false, lean: false, society: { maxConcurrentSubtasks: 3 },
      "society~no-foraging": { maxConcurrentSubtasks: 3 }, "verified-team": { mode: "verified" } };
    export function resolveProfile(id) {
      if (!Object.hasOwn(SOCIETIES, id)) throw new Error("private profile details");
      return { id, maxTurns: 24, society: SOCIETIES[id] };
    }
    export function createHarnessAgent(options) {
      return { async runTask(task) {
        writeFileSync(process.env.TEST_CAPTURE, JSON.stringify({ options, task }));
        if (process.env.TEST_RESULT) return JSON.parse(process.env.TEST_RESULT);
        return { status: "completed", turns: 2, toolCalls: 1, toolFailures: 0, startedAtMs: 100, endedAtMs: 200 };
      }};
    }
  `, `
    class Provider { constructor(options) { this.id = options.id; this.options = options; } }
    export class ChatCompletionsCompatibleProvider extends Provider {}
    export class AnthropicMessagesProvider extends Provider {}
  `);
  return {
    ...deploy,
    run({ profile = "society", extra = [], env = {} } = {}) {
      rmSync(deploy.capture, { force: true });
      const child = spawnSync(process.execPath, [deploy.entry, "--instruction-file", deploy.instruction, "--workdir", deploy.dir,
        "--result", deploy.result, "--model", "openai/example/model", ...(profile === null ? [] : ["--profile", profile]), ...extra], {
        cwd: deploy.dir, encoding: "utf8", timeout: 20_000,
        env: { PATH: process.env.PATH, TEST_CAPTURE: deploy.capture, OPENAI_API_KEY: "unit-fixture",
          OPENAI_BASE_URL: "https://provider.invalid/v1", ...env }
      });
      assert.equal(child.error, undefined);
      const resultText = readFileSync(deploy.result, "utf8");
      return { code: child.status, result: JSON.parse(resultText), resultText, stderr: child.stderr,
        ran: existsSync(deploy.capture), capture: () => JSON.parse(readFileSync(deploy.capture, "utf8")) };
    },
    /** A parts file in the deploy folder: JSON of `value`, or `value` itself when it is a string or bytes. */
    partsFile(value, name = "parts.json") {
      const path = join(deploy.dir, name);
      writeFileSync(path, typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value));
      return { path, sha256: sha256(readFileSync(path)) };
    }
  };
}

test("--society-parts-file gives the team its parts, and its width and seats default to the number of parts", (t) => {
  const f = stub(t);
  const parts = f.partsFile({ parts: PARTS });
  const run = f.run({ extra: ["--society-parts-file", parts.path] });
  assert.equal(run.code, 0);
  const { options } = run.capture();
  assert.deepEqual(options.profile, { id: "society", maxTurns: 24, society: { maxConcurrentSubtasks: 3, seats: 3, parts: PARTS } });
  assert.equal(run.result.partsSha256, parts.sha256);
  assert.equal(run.result.societySeats, 3);
});

test("--society-parts-file trims each goal and keeps a part's owner, a seat, as SocietyConfig.parts takes them", (t) => {
  const f = stub(t);
  const parts = f.partsFile({ parts: [{ goal: "  Write notes/alpha.txt  ", owner: "harness:member-02" }, { goal: "Write notes/beta.txt" }] });
  const run = f.run({ extra: ["--society-parts-file", parts.path] });
  assert.equal(run.code, 0);
  assert.deepEqual(run.capture().options.profile.society, { maxConcurrentSubtasks: 2, seats: 2,
    parts: [{ goal: "Write notes/alpha.txt", owner: "harness:member-02" }, { goal: "Write notes/beta.txt" }] });
});

test("--society-seats N gives the team N seats, with or without parts, and wins over the number of parts", (t) => {
  const f = stub(t);
  const alone = f.run({ extra: ["--society-seats", "4"] });
  assert.equal(alone.code, 0);
  assert.deepEqual(alone.capture().options.profile.society, { maxConcurrentSubtasks: 3, seats: 4 });
  assert.equal(alone.result.societySeats, 4);
  const parts = f.partsFile({ parts: [...PARTS.slice(0, 2), { ...PARTS[2], owner: "harness:member-05" }] });
  const run = f.run({ extra: ["--society-parts-file", parts.path, "--society-width", "3", "--society-seats", "5"] });
  assert.equal(run.code, 0);
  assert.deepEqual(run.capture().options.profile.society,
    { maxConcurrentSubtasks: 3, seats: 5, parts: [...PARTS.slice(0, 2), { ...PARTS[2], owner: "harness:member-05" }] });
  assert.equal(f.run({ extra: ["--society-seats", "20"] }).code, 0);
});

test("a part's owner must be one of the team's seats", (t) => {
  const f = stub(t);
  for (const [owner, extra] of [["harness:critic", []], ["harness:member-04", []], ["harness:member-04", ["--society-seats", "3"]]]) {
    const parts = f.partsFile({ parts: [{ goal: "Write a.md", owner }, { goal: "Write b.md" }, { goal: "Write c.md" }] });
    assertRefused(f.run({ extra: ["--society-parts-file", parts.path, ...extra] }), [owner, "Write a.md"]);
  }
});

test("--society-seats refuses anything but a whole number from 1 to 20", (t) => {
  const f = stub(t);
  for (const seats of ["0", "21", "100", "2.5", "x", "", "03"]) assertRefused(f.run({ extra: ["--society-seats", seats] }));
});

test("a team flag that needs seats is refused by a harness build that has no societySeatRoster", (t) => {
  const f = stub(t);
  writeFileSync(join(f.dir, "dist/index.js"), readFileSync(join(f.dir, "dist/index.js"), "utf8").replace("export function societySeatRoster", "function societySeatRoster"));
  const parts = f.partsFile({ parts: PARTS });
  assertRefused(f.run({ extra: ["--society-parts-file", parts.path] }));
  assertRefused(f.run({ extra: ["--society-seats", "3"] }));
  assert.equal(f.run({ extra: ["--society-integrator", "rewrite"] }).code, 0);
});

for (const mode of ["rewrite", "verifier-only"]) {
  test(`--society-integrator ${mode} sets the team's integratorMode and keeps the profile's width`, (t) => {
    const run = stub(t).run({ extra: ["--society-integrator", mode] });
    assert.equal(run.code, 0);
    assert.deepEqual(run.capture().options.profile.society, { maxConcurrentSubtasks: 3, integratorMode: mode });
    assert.equal(Object.hasOwn(run.result, "partsSha256"), false);
  });
}

test("--society-width K runs K members at once, with or without parts, and wins over the number of parts", (t) => {
  const f = stub(t);
  assert.deepEqual(f.run({ extra: ["--society-width", "5"] }).capture().options.profile.society, { maxConcurrentSubtasks: 5 });
  const parts = f.partsFile({ parts: PARTS });
  const run = f.run({ extra: ["--society-parts-file", parts.path, "--society-width", "2", "--society-integrator", "verifier-only"] });
  assert.equal(run.code, 0);
  assert.deepEqual(run.capture().options.profile.society,
    { maxConcurrentSubtasks: 2, seats: 3, parts: PARTS, integratorMode: "verifier-only" });
  assert.equal(f.run({ extra: ["--society-width", "32"] }).code, 0);
});

test("--society-parts-sha256 that matches the file's bytes is accepted, in either case", (t) => {
  const f = stub(t);
  const parts = f.partsFile({ parts: PARTS });
  for (const expected of [parts.sha256, parts.sha256.toUpperCase()]) {
    const run = f.run({ extra: ["--society-parts-file", parts.path, "--society-parts-sha256", expected] });
    assert.equal(run.code, 0);
    assert.equal(run.result.partsSha256, parts.sha256);
  }
});

test("a team flag also runs on a society profile with components turned off", (t) => {
  const run = stub(t).run({ profile: "society~no-foraging", extra: ["--society-integrator", "rewrite"] });
  assert.equal(run.code, 0);
  assert.deepEqual(run.capture().options.profile.society, { maxConcurrentSubtasks: 3, integratorMode: "rewrite" });
});

/** A refused run: exit 2, the usage_error result, one fixed stderr line, no agent built, and none of `privateText` shown. */
function assertRefused(run, privateText = []) {
  assert.equal(run.code, 2);
  assert.deepEqual(run.result, USAGE_ERROR);
  assert.equal(run.ran, false);
  assert.match(run.stderr, /^omega: [^\n]+\n$/);
  for (const text of privateText) assert.equal((run.resultText + run.stderr).includes(text), false, text);
}

test("--society-integrator refuses any value but rewrite or verifier-only", (t) => {
  const f = stub(t);
  for (const mode of ["", "Rewrite", "verifier", "verifier-only ", "none"]) {
    assertRefused(f.run({ extra: ["--society-integrator", mode] }));
  }
});

test("--society-width refuses anything but a whole number from 1 to 32", (t) => {
  const f = stub(t);
  for (const width of ["0", "33", "100", "3.5", "x", "", "03", "+3"]) assertRefused(f.run({ extra: ["--society-width", width] }));
});

const TOO_MANY = Array.from({ length: 21 }, (_, index) => ({ goal: `Write section ${index + 1} of the handbook` }));
for (const [label, value] of [
  ["a file that is not JSON", "{\"parts\": ["],
  ["a file that is not UTF-8", Buffer.from([0x7b, 0xff, 0xfe, 0x7d])],
  ["a file that starts with a byte order mark", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ parts: PARTS }))])],
  ["a file larger than 1 MiB", JSON.stringify({ parts: PARTS }) + " ".repeat(1024 * 1024)],
  ["a list instead of an object", JSON.stringify(PARTS)],
  ["a key besides parts and sha256", { parts: PARTS, notes: "fixture-private-note" }],
  ["a __proto__ key", "{\"parts\":[{\"goal\":\"Write a.md\"}],\"__proto__\":{\"parts\":[]}}"],
  ["no parts key", { sha256: "a".repeat(64) }],
  ["an empty list", { parts: [] }],
  ["parts that are not a list", { parts: { goal: "Write a.md" } }],
  ["21 parts, more than core's default maxSubtaskRuns", { parts: TOO_MANY }],
  ["a part that is not an object", { parts: ["Write a.md"] }],
  ["a part with a key besides goal and owner", { parts: [{ goal: "Write a.md", depends: "part-2" }] }],
  ["a part with no goal", { parts: [{ owner: "harness:member-01" }] }],
  ["a part with a blank goal", { parts: [{ goal: "  " }] }],
  ["a part whose goal is not text", { parts: [{ goal: 7 }] }],
  ["two parts with one goal once case and punctuation are ignored", { parts: [{ goal: "Write a.md" }, { goal: "write A md!" }] }],
  ["an owner who is not one of the team's seats", { parts: [{ goal: "Write a.md", owner: "harness:nobody" }] }],
  ["an owner that is not text", { parts: [{ goal: "Write a.md", owner: 1 }] }],
  ["a sha256 key (the hash is given with --society-parts-sha256)", { parts: PARTS, sha256: sha256(Buffer.from(JSON.stringify({ parts: PARTS }))) }]
]) {
  test(`--society-parts-file refuses ${label} before any model call`, (t) => {
    const f = stub(t);
    const parts = f.partsFile(value);
    assertRefused(f.run({ extra: ["--society-parts-file", parts.path] }), [parts.path, "fixture-private-note", "handbook", "Write a.md"]);
  });
}

test("--society-parts-file refuses a file it cannot read", (t) => {
  const f = stub(t);
  const missing = join(f.dir, "fixture-missing-parts.json");
  assertRefused(f.run({ extra: ["--society-parts-file", missing] }), [missing]);
  assertRefused(f.run({ extra: ["--society-parts-file", f.dir] }), [f.dir]);
});

test("--society-parts-file refuses a named pipe without reading it", { skip: process.platform === "win32" }, (t) => {
  const f = stub(t);
  const pipe = join(f.dir, "fixture-parts-pipe");
  assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
  assertRefused(f.run({ extra: ["--society-parts-file", pipe] }), [pipe]);
});

test("--society-parts-sha256 refuses a hash that does not match the file, a malformed one, and one with no file", (t) => {
  const f = stub(t);
  const parts = f.partsFile({ parts: PARTS });
  const other = sha256(Buffer.from("fixture-other-bytes"));
  assertRefused(f.run({ extra: ["--society-parts-file", parts.path, "--society-parts-sha256", other] }), [parts.path, parts.sha256, other]);
  for (const bad of ["", "abc", parts.sha256.slice(1), `${parts.sha256}0`, "g".repeat(64)]) {
    assertRefused(f.run({ extra: ["--society-parts-file", parts.path, "--society-parts-sha256", bad] }));
  }
  assertRefused(f.run({ extra: ["--society-parts-sha256", parts.sha256] }));
});

test("a team flag without a flat society profile is a usage error", (t) => {
  const f = stub(t);
  const parts = f.partsFile({ parts: PARTS });
  for (const profile of [null, "full", "lean", "verified-team"]) {
    for (const extra of [["--society-integrator", "rewrite"], ["--society-width", "3"], ["--society-seats", "3"], ["--society-parts-file", parts.path],
      ["--society-parts-file", parts.path, "--society-parts-sha256", parts.sha256]]) {
      assertRefused(f.run({ profile, extra }), [parts.path]);
    }
  }
});

test("a team flag with an unknown profile fails as an unknown profile does, naming no profile detail", (t) => {
  const run = stub(t).run({ profile: "unknown", extra: ["--society-integrator", "rewrite"] });
  assert.equal(run.code, 1);
  assert.equal(run.result.errorClass, "runtime_error:Error");
  assert.doesNotMatch(run.resultText + run.stderr, /private profile details/);
});

test("a team flag with --attempts above 1 is a usage error", (t) => {
  const f = stub(t);
  for (const attempts of ["2", "8"]) {
    assertRefused(f.run({ extra: ["--society-integrator", "rewrite", "--attempts", attempts, "--attempts-budget-usd", "1"] }));
  }
});

// A team result as the harness returns one, with the fields the entry must never publish.
const TEAM_RESULT = {
  status: "completed", turns: 6, toolCalls: 3, toolFailures: 0, startedAtMs: 100, endedAtMs: 900,
  usage: { inputTokens: 30, outputTokens: 6, costUsd: 0.03 },
  output: "fixture-private-answer",
  societyWidth: { asked: 3, ran: 3 },
  societyMemberRuns: [{ subtaskId: "part-1", memberId: "harness:member-01", sessionId: "fixture-private-session" },
    { subtaskId: "part-2", memberId: "harness:member-02", sessionId: "fixture-private-session-2" },
    { subtaskId: "part-3", memberId: "harness:member-03", sessionId: "fixture-private-session-3" },
    { subtaskId: "integrate", memberId: "harness:member-01", sessionId: "fixture-private-session-4" }],
  societyWork: { integration: { outcome: "integrated", mode: "verifier-only", uncheckedNote: "fixture-private-note" } },
  societyTelemetry: {
    members: [{ partId: "part-1", memberId: "harness:researcher", attempt: 1, status: "completed",
      tokens: { input: 10, output: 2, total: 12 }, costUsd: 0.01 }],
    integrator: { memberId: "harness:researcher", runs: 1, tokens: { input: 0, output: 0, total: 0 }, costUsd: 0,
      integratorMode: "verifier-only", integratorRan: true, integratorVerifyCalls: 1, integratorRewriteCalls: 0,
      memberConflict: true, memberConflictPaths: 2, integratorVerified: true, integratorChecksRun: 2, conflictPaths: ["fixture-private-path"] },
    coordination: { tokens: { input: 1, output: 1, total: 2 }, costUsd: 0.001 },
    totals: { tokens: { input: 11, output: 3, total: 14 }, costUsd: 0.011 }
  }
};
const TEAM_FIELDS = {
  societyWidth: { asked: 3, ran: 3 },
  seatedMembers: 3,
  societyIntegrator: { integratorMode: "verifier-only", integratorRan: true, integratorVerifyCalls: 1, integratorRewriteCalls: 0,
    integratorVerified: true, integratorChecksRun: 2, memberConflict: true, memberConflictPaths: 2, runs: 1, tokens: { input: 0, output: 0, total: 0 }, costUsd: 0 }
};
const PUBLIC = { status: "completed", turns: 6, toolCalls: 3, toolFailures: 0, startedAtMs: 100, endedAtMs: 900,
  usage: { inputTokens: 30, outputTokens: 6, costUsd: 0.03 },
  routeAudit: { model: { given: "openai/example/model", matched: "unlisted" }, baseUrl: "https://provider.invalid",
    window: { contextTokens: null, configuredContextTokens: 180_000, source: "default", basis: "default" },
    replay: { enabled: true, source: "default" } },
  warnings: [] };

test("a team run's result gains its width, its integrating step and the parts file's hash: numbers, booleans and fixed words only", (t) => {
  const f = stub(t);
  const parts = f.partsFile({ parts: PARTS });
  const run = f.run({ extra: ["--society-parts-file", parts.path], env: { TEST_RESULT: JSON.stringify(TEAM_RESULT) } });
  assert.equal(run.code, 0);
  assert.deepEqual(run.result, { ...PUBLIC, ...TEAM_FIELDS, societySeats: 3, partsSha256: parts.sha256 });
  assert.doesNotMatch(run.resultText + run.stderr, /fixture-|harness:|part-1|notes\//);
});

test("--profile society with no team flag reports the team fields too, without societySeats or partsSha256", (t) => {
  const run = stub(t).run({ env: { TEST_RESULT: JSON.stringify(TEAM_RESULT) } });
  assert.equal(run.code, 0);
  assert.deepEqual(run.result, { ...PUBLIC, ...TEAM_FIELDS });
});

test("a rewrite run's integrator entry carries its spend and none of the verifier-only fields", (t) => {
  const integrator = { memberId: "harness:critic", runs: 1, tokens: { input: 200, output: 40, total: 240 }, costUsd: 0.03, costSource: "reported" };
  const result = { ...TEAM_RESULT, societyTelemetry: { ...TEAM_RESULT.societyTelemetry, integrator } };
  const run = stub(t).run({ extra: ["--society-integrator", "rewrite"], env: { TEST_RESULT: JSON.stringify(result) } });
  assert.equal(run.code, 0);
  assert.deepEqual(run.result.societyIntegrator, { runs: 1, tokens: { input: 200, output: 40, total: 240 }, costUsd: 0.03, costSource: "reported" });
  for (const field of WIRING) assert.equal(Object.hasOwn(run.result.societyIntegrator, field), false, field);
});

test("the team fields keep only well-formed values: unknown figures stay, anything else is dropped", (t) => {
  const integrator = { runs: "1", tokens: { input: "unknown", output: "unknown", total: "unknown" }, costUsd: "unknown",
    costSource: "guessed", integratorMode: "other", integratorRan: "yes", integratorVerifyCalls: -1, integratorRewriteCalls: 1.5,
    integratorVerified: 1, integratorChecksRun: "2", memberConflict: null, memberConflictPaths: ["fixture-private-path"] };
  const result = { ...TEAM_RESULT, societyWidth: { asked: 3, ran: 1, reason: "sharedWorkdir" },
    societyTelemetry: { ...TEAM_RESULT.societyTelemetry, integrator } };
  const run = stub(t).run({ env: { TEST_RESULT: JSON.stringify(result) } });
  assert.equal(run.code, 0);
  assert.deepEqual(run.result.societyWidth, { asked: 3, ran: 1, reason: "sharedWorkdir" });
  assert.deepEqual(run.result.societyIntegrator, { tokens: { input: "unknown", output: "unknown", total: "unknown" }, costUsd: "unknown" });
  const odd = stub(t).run({ env: { TEST_RESULT: JSON.stringify({ ...TEAM_RESULT, societyWidth: { asked: "3", ran: 3, reason: "fixture-private" },
    societyTelemetry: { integrator: "fixture-private" }, societyMemberRuns: "fixture-private" }) } });
  assert.equal(Object.hasOwn(odd.result, "societyWidth"), false);
  assert.equal(Object.hasOwn(odd.result, "seatedMembers"), false);
  assert.equal(Object.hasOwn(odd.result, "societyIntegrator"), false);
  assert.doesNotMatch(odd.resultText, /fixture-/);
});

test("a single-agent run publishes no team field, even when its result carries one", (t) => {
  const f = stub(t);
  for (const profile of [null, "full"]) {
    const run = f.run({ profile, env: { TEST_RESULT: JSON.stringify(TEAM_RESULT) } });
    assert.equal(run.code, 0);
    assert.deepEqual(run.result, PUBLIC);
    assert.equal(run.capture().options.profile.society, false);
  }
});

/**
 * The team deploy folder: the real built harness, with the lean set of components and no web search (as the harness's own
 * team tests run it), and a scripted model in place of the provider. The model answers every call at once with no tool
 * call, a member after a short wait so that members overlap, and logs one word per call: `planner` for the society
 * planner's call, `bid` for core's model bidder (it gives every listed seat the same fit), `tools` for a call with tools (a
 * member or integrating run), `plain` for any other.
 */
function team(t, partCount = PARTS.length) {
  const deploy = deployFolder(t, `
    import * as harness from ${JSON.stringify(repoFile("packages/agent-harness/dist/index.js"))};
    export * from ${JSON.stringify(repoFile("packages/agent-harness/dist/index.js"))};
    export function resolveProfile(id) {
      const profile = harness.resolveProfile(id);
      return profile.society === false ? profile : { ...profile, organs: harness.leanProfile().organs, webSearch: false };
    }
  `, `
    import { appendFileSync } from "node:fs";
    import { functionModel } from ${JSON.stringify(repoFile("packages/core/dist/testing.js"))};
    const PLANNER = "You are the planner for a society of agents";
    const text = (message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    function scripted(options) {
      return functionModel({ id: options.id, respond: async (request) => {
        const usage = { inputTokens: 10, outputTokens: 2, costUsd: 0.001 };
        if (request.messages.map(text).join("\\n").includes(PLANNER)) {
          appendFileSync(process.env.TEST_CALLS, "planner\\n");
          return { content: JSON.stringify({ mode: "society", rationale: "the planner's own", subtasks: [] }), usage };
        }
        if (request.messages.map(text).join("\\n").includes('{"scores":[')) {
          appendFileSync(process.env.TEST_CALLS, "bid\\n");
          const ids = [...request.messages.map(text).join("\\n").matchAll(/^- id=(\\S+) \\|/gm)].map((match) => match[1]);
          return { content: JSON.stringify({ scores: ids.map((id) => ({ id, fitScore: 80, rationale: "any seat" })) }), usage };
        }
        if ((request.tools ?? []).length === 0) { appendFileSync(process.env.TEST_CALLS, "plain\\n"); return { content: "ok", usage }; }
        appendFileSync(process.env.TEST_CALLS, "tools\\n");
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { content: "The part is written.", usage };
      } });
    }
    export class ChatCompletionsCompatibleProvider { constructor(options) { return scripted(options); } }
    export class AnthropicMessagesProvider { constructor(options) { return scripted(options); } }
  `);
  const root = folder(t, "omega-harbor-team-");
  const workdir = join(root, "work");
  mkdirSync(workdir);
  const calls = join(root, "calls.txt");
  const partsPath = join(root, "parts.json");
  writeFileSync(partsPath, JSON.stringify({ parts: partCount === PARTS.length ? PARTS
    : Array.from({ length: partCount }, (_, index) => ({ goal: `Write notes/note_${index + 1}.txt with note ${index + 1}` })) }, null, 2));
  return {
    workdir, partsPath, partsSha256: sha256(readFileSync(partsPath)),
    run(extra) {
      const child = spawnSync(process.execPath, [deploy.entry, "--instruction-file", deploy.instruction, "--workdir", workdir,
        "--result", deploy.result, "--model", "openai/example/model", "--profile", "society", ...extra], {
        cwd: deploy.dir, encoding: "utf8", timeout: 170_000,
        env: { PATH: process.env.PATH, TEST_CALLS: calls, OPENAI_API_KEY: "unit-fixture", OPENAI_BASE_URL: "https://provider.invalid/v1",
          OMEGA_TRACE_EXPORT_MODE: "off" }
      });
      assert.equal(child.error, undefined);
      const resultText = readFileSync(deploy.result, "utf8");
      const words = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
      return { code: child.status, result: JSON.parse(resultText), resultText, stderr: child.stderr,
        plannerCalls: words.filter((word) => word === "planner").length, bidCalls: words.filter((word) => word === "bid").length,
        toolCalls: words.filter((word) => word === "tools").length };
    }
  };
}

test("a scripted team of three given parts at a width of three on three seats, integrator rewrite: one integrating run, no verifier-only fields",
  { timeout: 200_000 }, (t) => {
    const f = team(t);
    const run = f.run(["--society-parts-file", f.partsPath, "--society-parts-sha256", f.partsSha256, "--society-width", "3",
      "--society-integrator", "rewrite"]);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.result.status, "completed");
    assert.equal(run.plannerCalls, 0);
    assert.ok(run.toolCalls >= 4, `three part runs and the integrating run, got ${run.toolCalls}`);
    assert.equal(run.bidCalls, 0);
    assert.deepEqual(run.result.societyWidth, { asked: 3, ran: 3 });
    assert.equal(run.result.seatedMembers, 3);
    assert.equal(run.result.societySeats, 3);
    assert.equal(run.result.partsSha256, f.partsSha256);
    const integrator = run.result.societyIntegrator;
    assert.equal(integrator.runs, 1);
    assert.equal(typeof integrator.tokens.input, "number");
    assert.ok(integrator.tokens.input > 0);
    for (const field of WIRING) assert.equal(Object.hasOwn(integrator, field), false, field);
    assert.doesNotMatch(run.resultText, /notes\/|alpha|harness:|The part is written/);
    assert.doesNotMatch(run.stderr, /notes\/alpha/);
    assert.equal(run.resultText.includes(f.workdir), false);
  });

test("a scripted team of five given parts, width and seats defaulting to five, integrator verifier-only: five seated members, no integrating run, nothing checked",
  { timeout: 200_000 }, (t) => {
    const f = team(t, 5);
    const run = f.run(["--society-parts-file", f.partsPath, "--society-integrator", "verifier-only"]);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.result.status, "completed");
    assert.equal(run.plannerCalls, 0);
    assert.equal(run.bidCalls, 0);
    assert.ok(run.toolCalls >= 5, `five part runs, got ${run.toolCalls}`);
    assert.deepEqual(run.result.societyWidth, { asked: 5, ran: 5 });
    assert.equal(run.result.seatedMembers, 5);
    assert.equal(run.result.societySeats, 5);
    assert.equal(run.result.partsSha256, f.partsSha256);
    // The verifier-only path makes no integrating run: its entry is a known 0 (a cost source is named for a nonzero cost only).
    // A Harbor task names no required output, so the verifier runs, checks none and the run is not verified.
    const { costSource, ...integrator } = run.result.societyIntegrator;
    assert.deepEqual(integrator, {
      integratorMode: "verifier-only", integratorRan: true, integratorVerifyCalls: 1, integratorRewriteCalls: 0,
      integratorVerified: false, integratorChecksRun: 0, memberConflict: false, memberConflictPaths: 0,
      runs: 1, tokens: { input: 0, output: 0, total: 0 }, costUsd: 0
    });
    assert.ok(costSource === undefined || ["reported", "ledger", "estimated"].includes(costSource), String(costSource));
    assert.doesNotMatch(run.resultText, /notes\/|alpha|harness:|The part is written/);
    assert.doesNotMatch(run.stderr, /notes\/alpha/);
    assert.equal(run.resultText.includes(f.workdir), false);
  });
