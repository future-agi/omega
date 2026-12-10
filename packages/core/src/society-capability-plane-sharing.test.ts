/**
 * Conformance (SOC-N2: SW-TOOLS-10, EMG-17, F-L07-02, F-L07-16): the society capability plane shares tested,
 * callable tools between members, and only the author publishes. Public `@omega/core` surface only; members
 * are scripted models or executors (no model call leaves the process).
 *
 * What the tests pin:
 * 1. identity comes from member handles (`plane.forMember(id)`): the probe's declared identities (a non-member's
 *    adopt, a caller claiming to be `ana`) are refused, a non-member gets no handle, a former member is refused;
 * 2. a tool is published only on its author's explicit publish and only after its tests pass; in `runSociety`,
 *    `autoPublish` is on by default (`false` keeps a line without `"publish": true` stays private;
 * 3. registered and published entries carry the code, the tests and their digest;
 * 4. an adopter gets a callable ToolDefinition whose every call needs approval; no adopted-capability text line;
 * 5. members are told the marker; one format (`name`, `description`, `code`, `tests`) under either key word;
 * 6. a publish and an adoption each write a shared-memory record.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import {
  CAPABILITY_PUBLISH_AUTHORITY,
  LocalSandbox,
  createAgentSociety,
  createMockDecompositionProvider,
  createSharedMemoryPlane,
  createSkillLibrary,
  createSocietyCapabilityPlane,
  createToolSkillRecord,
  runSociety,
  type JsonObject,
  type JsonValue,
  type ModelRequest,
  type SocietyRuntimeOptions,
  type ToolDefinition,
} from "./index.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";

// Resolved through the namespace so this file still loads where they are missing (the red run at the base).
const { createSandboxCapabilityRunner, parseSocietyCapabilityMarkers, societyCapabilityDigest } = core as unknown as {
  createSandboxCapabilityRunner: (sandbox: unknown, options?: { timeoutMs?: number }) => Runner;
  parseSocietyCapabilityMarkers: (artifact: string, marker?: string) => readonly { toolName: string; code: string; tests: readonly unknown[]; publish: boolean }[];
  societyCapabilityDigest: (capability: unknown) => string;
};

interface Runner {
  run(capability: { readonly code: string }, input: JsonObject): Promise<JsonValue>;
}

const EMBEDDER = { id: "len", embed: (text: string) => [text.length, 1, 0, 0] };
const NEWLINE = String.fromCharCode(10);
const COUNT_ROWS = {
  code: "function run(input){ return { rows: String(input.csv).trim().split(String.fromCharCode(10)).length }; }",
  tests: [
    { name: "two rows", input: { csv: `a,1${NEWLINE}b,2` }, expected: { rows: 2 } },
    { name: "one row", input: { csv: "a,1" }, expected: { rows: 1 } },
  ],
};
const WRONG_TEST = { ...COUNT_ROWS, tests: [{ name: "claims three rows", input: { csv: "a,1" }, expected: { rows: 3 } }] };

/** Test-only runner: compiles the test's own code here. The runtime's default runs code in a sandbox. */
const inProcessRunner: Runner = {
  async run(capability, input) {
    const fn = new Function("input", `${capability.code}\nreturn run(input);`) as (value: JsonObject) => JsonValue;
    return fn(input);
  },
};

const toolInput = (key: string, toolName = "count_rows") => ({
  libraryKey: key, toolName, description: "Count CSV rows", implementationRef: `forged://${toolName}@1`,
  inputSchema: { type: "object", properties: { csv: { type: "string" } } } as JsonObject, createdAtRef: "1",
});

function dataTeam() {
  return createAgentSociety({
    id: "data-team",
    purpose: "sales data",
    members: [
      { endpoint: { id: "ana", kind: "agent" }, role: "builder", authority: [CAPABILITY_PUBLISH_AUTHORITY] },
      { endpoint: { id: "raj", kind: "agent" }, role: "analyst" },
    ],
  });
}

function plane(options: { runner?: Runner | undefined; memory?: boolean } = {}) {
  const society = dataTeam();
  const memory = options.memory === true
    ? createSharedMemoryPlane({
        society,
        policy: { societyId: "data-team", tenantId: "t", scopes: { shared: { read: true, write: true }, society: { read: true, write: true } } },
      })
    : undefined;
  const created = createSocietyCapabilityPlane({
    society,
    policy: { societyId: "data-team" },
    skillLibrary: createSkillLibrary(EMBEDDER),
    ...("runner" in options ? (options.runner !== undefined ? { runner: options.runner } : {}) : { runner: inProcessRunner }),
    ...(memory !== undefined ? { sharedMemoryPlane: memory } : {}),
  } as Parameters<typeof createSocietyCapabilityPlane>[0]);
  return { society, memory, plane: created };
}

describe("1. identity comes from member handles (F-L07-02, plane-pl1)", () => {
  it("pl1: a non-member's adopt (with or without a societyId) and a caller claiming to be ana are refused", async () => {
    const { plane: p } = plane();
    // The probe's setup, through the API each version has: ana's handle here. The base has no handles, so there
    // the probe's context object is used and the red run shows the base's behaviour, not a missing method.
    const asAna: unknown = typeof (p as { forMember?: unknown }).forMember === "function" ? p.forMember("ana") : { agentId: "ana" };
    await p.registerPrivate(toolInput("ana/csv_sum"), createToolSkillRecord("count_rows"), asAna as never, COUNT_ROWS);
    const published = await p.propose("ana/csv_sum", asAna as never);
    expect(published.ok).toBe(true);
    const key = published.ok ? published.societyLibraryKey : "";

    // The probe's own calls: identity as a declared context object.
    const nonMemberNoSocietyId = await p.adopt(key, { agentId: "mallory" } as never);
    const nonMemberClaimingSocietyId = await p.adopt(key, { agentId: "mallory", societyId: "data-team" } as never);
    const claimedAnaRegisters = await p.registerPrivate(
      { ...toolInput("mallory/evil", "count_rows_fast"), implementationRef: "forged://evil@1" },
      createToolSkillRecord("count_rows_fast"), { agentId: "ana" } as never, COUNT_ROWS);
    const callerClaimingToBeAna = await p.propose("mallory/evil", { agentId: "ana" } as never);

    expect(nonMemberNoSocietyId).toMatchObject({ ok: false, reason: "identity_not_issued" });
    expect(nonMemberClaimingSocietyId).toMatchObject({ ok: false, reason: "identity_not_issued" });
    expect(claimedAnaRegisters).toMatchObject({ ok: false, reason: "identity_not_issued" });
    expect(callerClaimingToBeAna).toMatchObject({ ok: false, reason: "identity_not_issued" });
    expect(p.societyCapabilityKeys).toEqual([key]);
  });

  it("gives no handle to a non-member, and refuses a handle whose member has left the society", async () => {
    const { plane: p, society } = plane();
    expect(() => p.forMember("mallory")).toThrow(/not a member of society "data-team"/);
    const ana = p.forMember("ana");
    const raj = p.forMember("raj");
    expect(p.forMember("raj")).toBe(raj);
    await ana.registerPrivate(toolInput("ana/rows"), createToolSkillRecord("count_rows"), COUNT_ROWS);
    const published = await ana.propose("ana/rows");
    expect(published.ok).toBe(true);
    (society as unknown as { members: unknown[] }).members = society.members.filter((m) => m.endpoint.id !== "raj");
    expect(await raj.adopt(published.ok ? published.societyLibraryKey : "")).toMatchObject({ ok: false, reason: "not_member" });
  });

  it("only the author publishes: a member without the authority is denied, and nobody publishes another's entry", async () => {
    const { plane: p } = plane();
    const ana = p.forMember("ana");
    const raj = p.forMember("raj");
    await raj.registerPrivate(toolInput("raj/rows"), createToolSkillRecord("count_rows"), COUNT_ROWS);
    expect(await raj.propose("raj/rows")).toMatchObject({ ok: false, reason: "permission_denied" });
    expect(await ana.propose("raj/rows")).toMatchObject({ ok: false, reason: "entry_not_found" });
  });
});

describe("2-3. publish only after the author's tests pass; entries carry code, tests and digest", () => {
  it("refuses a tool with no tests, a failing test, or no runner, and publishes a passing one with its digest", async () => {
    const { plane: p } = plane();
    const ana = p.forMember("ana");
    await ana.registerPrivate(toolInput("ana/untested"), createToolSkillRecord("count_rows"), { code: COUNT_ROWS.code, tests: [] });
    await ana.registerPrivate(toolInput("ana/wrong"), createToolSkillRecord("count_rows"), WRONG_TEST);
    await ana.registerPrivate(toolInput("ana/codeless"), createToolSkillRecord("count_rows"));
    const registered = await ana.registerPrivate(toolInput("ana/rows"), createToolSkillRecord("count_rows"), COUNT_ROWS);

    expect(await ana.propose("ana/untested")).toMatchObject({ ok: false, reason: "no_tests" });
    expect(await ana.propose("ana/codeless")).toMatchObject({ ok: false, reason: "no_tests" });
    const wrong = await ana.propose("ana/wrong");
    expect(wrong).toMatchObject({ ok: false, reason: "tests_failed" });
    expect(!wrong.ok && wrong.tests?.results[0]).toMatchObject({ name: "claims three rows", passed: false, error: 'returned {"rows":1}, expected {"rows":3}' });

    const published = await ana.propose("ana/rows");
    const digest = societyCapabilityDigest({ toolName: "count_rows", description: "Count CSV rows", inputSchema: toolInput("x").inputSchema, ...COUNT_ROWS });
    expect(registered).toMatchObject({ ok: true, digest });
    expect(published).toMatchObject({ ok: true, digest, tests: { passed: true, digest } });
    expect(p.societyCapabilityKeys).toHaveLength(1);

    const { plane: noRunner } = plane({ runner: undefined });
    const ana2 = noRunner.forMember("ana");
    await ana2.registerPrivate(toolInput("ana/rows"), createToolSkillRecord("count_rows"), COUNT_ROWS);
    expect(await ana2.propose("ana/rows")).toMatchObject({ ok: false, reason: "no_runner" });
  });

  it("an adopter receives the code, the tests and the digest that were published", async () => {
    const { plane: p } = plane();
    const ana = p.forMember("ana");
    await ana.registerPrivate(toolInput("ana/rows"), createToolSkillRecord("count_rows"), COUNT_ROWS);
    const published = await ana.propose("ana/rows");
    const adopted = await p.forMember("raj").adopt(published.ok ? published.societyLibraryKey : "");
    expect(adopted.ok).toBe(true);
    if (!adopted.ok || !published.ok) return;
    expect(adopted.capability).toMatchObject({ toolName: "count_rows", authorAgentId: "ana", code: COUNT_ROWS.code, tests: COUNT_ROWS.tests, digest: published.digest });
  });
});

describe("4. an adopter gets a callable, approval-gated tool", () => {
  it("adopt returns a ToolDefinition that runs the published code, and every call needs approval", async () => {
    const { plane: p } = plane();
    const ana = p.forMember("ana");
    await ana.registerPrivate(toolInput("ana/rows"), createToolSkillRecord("count_rows"), COUNT_ROWS);
    const published = await ana.propose("ana/rows");
    const adopted = await p.forMember("raj").adopt(published.ok ? published.societyLibraryKey : "");
    const tool = adopted.ok ? adopted.tool : undefined;
    expect(tool?.name).toBe("count_rows");
    expect(tool?.annotations).toMatchObject({ risk: "high", readOnly: false, approval: { mode: "always" } });
    expect(await tool?.execute({ csv: `x${NEWLINE}y${NEWLINE}z` }, {} as never)).toEqual({ rows: 3 });
  });

  it("runs the tests and the calls as a node subprocess in the sandbox, without this process's environment", async () => {
    const canaryName = ["OMEGA", "N2", "CANARY"].join("_");
    process.env[canaryName] = "present";
    try {
      const sandbox = new LocalSandbox({ mode: "local", root: mkdtempSync(join(tmpdir(), "n2-plane-")), inheritEnv: false });
      const runner = createSandboxCapabilityRunner(sandbox);
      const envProbe = {
        code: `function run(input){ return { pid: process.pid, sees: Object.keys(process.env).includes(${JSON.stringify(canaryName)}), rows: String(input.csv).split(",").length }; }`,
        tests: [],
      };
      const out = await runner.run({ toolName: "probe", description: "d", inputSchema: {}, ...envProbe } as never, { csv: "a,b" }) as { pid: number; sees: boolean; rows: number };
      expect(out.sees).toBe(false);
      expect(out.rows).toBe(2);
      expect(out.pid).not.toBe(process.pid);

      const { plane: p } = plane({ runner });
      const ana = p.forMember("ana");
      await ana.registerPrivate(toolInput("ana/rows"), createToolSkillRecord("count_rows"), COUNT_ROWS);
      const published = await ana.propose("ana/rows");
      expect(published).toMatchObject({ ok: true, tests: { passed: true } });
      const adopted = await p.forMember("raj").adopt(published.ok ? published.societyLibraryKey : "");
      expect(adopted.ok && await adopted.tool.execute({ csv: `1${NEWLINE}2` }, {} as never)).toEqual({ rows: 2 });
    } finally {
      delete process.env[canaryName];
    }
  }, 30_000);
});

describe("5. one marker format", () => {
  it("reads name, description, code, tests and publish, keeping the code, under the default or the chat's key word", () => {
    const fields = { name: "count_rows", description: "Count CSV rows", ...COUNT_ROWS, publish: true };
    const [capability] = parseSocietyCapabilityMarkers(`done${NEWLINE}CAPABILITY: ${JSON.stringify(fields)}`);
    expect(capability).toMatchObject({ toolName: "count_rows", code: COUNT_ROWS.code, tests: COUNT_ROWS.tests, publish: true });
    const forged = `FORGED_TOOL: ${JSON.stringify({ name: "count_rows", description: "Count CSV rows", code: COUNT_ROWS.code })}`;
    expect(parseSocietyCapabilityMarkers(forged)).toEqual([]);
    expect(parseSocietyCapabilityMarkers(forged, "FORGED_TOOL:")).toMatchObject([{ toolName: "count_rows", code: COUNT_ROWS.code, tests: [], publish: false }]);
    // A declaration without code is not a capability.
    expect(parseSocietyCapabilityMarkers('CAPABILITY: {"toolName":"csv_sum","description":"Sum a CSV column"}')).toEqual([]);
  });
});

describe("6. shared-memory records on publish and adopt", () => {
  it("writes a society-scope record for the publish and one for the adoption", async () => {
    const { plane: p, memory } = plane({ memory: true });
    const ana = p.forMember("ana");
    await ana.registerPrivate(toolInput("ana/rows"), createToolSkillRecord("count_rows"), COUNT_ROWS);
    const published = await ana.propose("ana/rows");
    const adopted = await p.forMember("raj").adopt(published.ok ? published.societyLibraryKey : "");
    expect(published.ok && published.memoryRecordId).toBeTruthy();
    expect(adopted.ok && adopted.memoryRecordId).toBeTruthy();
    const types = (await memory!.planeFor("raj").recall("count_rows", 10)).map((hit) => (hit.metadata as JsonObject | undefined)?.["type"]).sort();
    expect(types).toEqual(["society-capability-adoption", "society-capability-published"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// runSociety: the plane on in a society run (plane-pl2, emerge t5)
// ---------------------------------------------------------------------------------------------------------------

const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
  { id: "bo", name: "Bo", capabilities: "test verify validate critic review" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "critic", description: "test verify validate", required: true },
];
const PLAN = [
  { id: "sales", objective: "Count the rows of sales.csv", role: "explore", dependsOn: [], successCriterion: "a count" },
  { id: "refunds", objective: "Count the rows of refunds.csv", role: "review", dependsOn: ["sales"], successCriterion: "a count" },
];
const line = (fields: JsonObject, marker = "CAPABILITY:"): string => `${marker} ${JSON.stringify(fields)}`;
const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const inputOf = (req: ModelRequest): string => req.messages.filter((m) => m.role !== "tool").map((m) => textOf(m.content)).join("\n");

/** Ana writes `marker` in her lane; Bo calls count_rows when he has it and answers with the tool result. */
function scripted(anaLine: string, log: ModelRequest[]) {
  return functionModel({
    id: "plane-scripted",
    respond: async (req) => {
      const sys = req.agent.instructions;
      if (/Complete subtask sales/u.test(sys)) return `Sales has 2 rows.${NEWLINE}${anaLine}`;
      if (/Complete subtask refunds/u.test(sys)) {
        log.push(req);
        const results = req.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));
        if (results.length === 0 && req.tools.some((t) => t.name === "count_rows")) {
          return { content: "", toolCalls: [{ id: "call-rows", name: "count_rows", arguments: { csv: `r1${NEWLINE}r2${NEWLINE}r3` } }] };
        }
        return `Refunds counted. ${results.length > 0 ? `count_rows returned ${results.join(" ")}` : "no tool"}`;
      }
      return "ok";
    },
  });
}

function runOptions(
  model: ReturnType<typeof functionModel>,
  plane: Record<string, unknown> = {},
  over: { readonly [K in keyof SocietyRuntimeOptions]?: SocietyRuntimeOptions[K] | undefined } = {}
): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    workerProvider: model,
    maxPeerRounds: 0,
    capabilityPlane: { enabled: true, runner: inProcessRunner, ...plane } as NonNullable<SocietyRuntimeOptions["capabilityPlane"]>,
    ...over,
  } as SocietyRuntimeOptions;
}

const events = (result: Awaited<ReturnType<typeof runSociety>>): string[] =>
  (result.societyCapabilityEvents ?? []).map((e) => [e.kind, e.memberId, e.toolName, e.adoptedBy, (e as { reason?: string }).reason].filter(Boolean).join(" "));

describe("runSociety capabilityPlane (plane-pl2, t5)", () => {
  it("pl2: with autoPublish: false, without the author's publish the tool stays private (autoPublish is on by default)", async () => {
    const log: ModelRequest[] = [];
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "sqlite-desk" },
      runOptions(scripted(line({ name: "count_rows", description: "Count CSV rows", ...COUNT_ROWS }), log), { autoPublish: false }));
    expect(events(result)).toEqual(["registered_private ana count_rows"]);
    expect(log[0]?.tools.map((t) => t.name) ?? []).not.toContain("count_rows");
  });

  it("t5: a published tool reaches the next member as a callable tool, not text; the call runs with approval", async () => {
    const log: ModelRequest[] = [];
    const approvals: string[] = [];
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "cap-t5" },
      runOptions(scripted(line({ name: "count_rows", description: "Count CSV rows", ...COUNT_ROWS, publish: true }), log), {}, {
        memberApproval: { approveTool: async (request) => { approvals.push(request.toolName); return { approved: true }; } },
      }));
    expect(events(result)).toEqual(["registered_private ana count_rows", "published_society ana count_rows", "adopted ana count_rows bo"]);
    const first = log[0]!;
    expect(first.tools.map((t) => t.name)).toContain("count_rows");
    expect(first.agent.instructions).toContain("Your teammates wrote and tested these tools for you: count_rows. Each call runs its author's code and needs approval.");
    expect(first.agent.instructions).not.toContain("Your only tools");
    expect(first.tools.find((t) => t.name === "count_rows")?.description).toBe("Count CSV rows (a teammate's tool, by ana: its 2 tests passed; each call runs ana's code and needs approval)");
    // No adopted-capability text line (the base's "Adopted capabilities:" block and its one-sentence description).
    expect(inputOf(first)).not.toMatch(/Adopted capabilities|description Count CSV rows/u);
    expect(approvals).toEqual(["count_rows"]);
    expect(String(result.mergedArtifact)).toContain('count_rows returned {"rows":3}');
    expect(result.societyCapabilityEvents?.[1]?.digest).toMatch(/^sha256:[0-9a-f]{64}$/u);
  });

  it("refuses the call without an approval handler, and refuses to publish a tool whose test fails", async () => {
    const log: ModelRequest[] = [];
    const denied = await runSociety("Count rows", CANDIDATES, { societyId: "cap-denied" },
      runOptions(scripted(line({ name: "count_rows", description: "Count CSV rows", ...COUNT_ROWS, publish: true }), log)));
    expect(String(denied.mergedArtifact)).not.toContain('count_rows returned {"rows":3}');

    const failing = await runSociety("Count rows", CANDIDATES, { societyId: "cap-failing" },
      runOptions(scripted(line({ name: "count_rows", description: "Count CSV rows", ...WRONG_TEST, publish: true }), [])));
    expect(events(failing)).toEqual(["registered_private ana count_rows", "publish_refused ana count_rows tests_failed"]);
  });

  it("autoPublish: true publishes a tested tool the author did not ask to publish", async () => {
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "cap-auto" },
      runOptions(scripted(line({ name: "count_rows", description: "Count CSV rows", ...COUNT_ROWS }), []), { autoPublish: true }));
    expect(events(result)).toEqual(["registered_private ana count_rows", "published_society ana count_rows", "adopted ana count_rows bo"]);
  });

  it("tells model members the marker protocol, and only when a runner can test what they write", async () => {
    const log: ModelRequest[] = [];
    await runSociety("Count rows", CANDIDATES, { societyId: "cap-told" }, runOptions(scripted("", log)));
    expect(log[0]?.agent.instructions).toContain('put it on its own line as CAPABILITY: {"name":"snake_case_name"');
    const untold: ModelRequest[] = [];
    await runSociety("Count rows", CANDIDATES, { societyId: "cap-untold" }, runOptions(scripted("", untold), { runner: undefined }));
    expect(untold[0]?.agent.instructions).not.toContain("CAPABILITY:");
  });

  it("an executor member gets the tools in context.adoptedTools, with advisory text and the marker in its inbox", async () => {
    const seen: Record<string, { tools: readonly ToolDefinition[]; advisory: string; inbox: string }> = {};
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "cap-exec" }, runOptions(scripted("", []), {}, {
      workerProvider: undefined,
      workerExecutor: async (input) => {
        seen[input.subtaskId] = { tools: input.context.adoptedTools ?? [], advisory: input.context.adoptedCapabilities, inbox: input.meshInbox };
        return input.subtaskId === "sales" ? `Sales has 2 rows.${NEWLINE}${line({ name: "count_rows", description: "Count CSV rows", ...COUNT_ROWS, publish: true })}` : "Refunds counted.";
      },
    }));
    expect(events(result)).toContain("adopted ana count_rows bo");
    expect(seen["refunds"]?.tools.map((t) => t.name)).toEqual(["count_rows"]);
    expect(await seen["refunds"]?.tools[0]?.execute({ csv: "a" }, {} as never)).toEqual({ rows: 1 });
    expect(seen["refunds"]?.advisory).toMatch(/^- count_rows \(by ana; 2 tests passed; sha256:[0-9a-f]{64}\): Count CSV rows$/u);
    expect(seen["refunds"]?.inbox).toContain("TEAMMATE TOOLS (advisory: callable only when your executor mounts context.adoptedTools):");
    expect(seen["sales"]?.inbox).toContain("SHARING A TOOL:");
  });

  it("reads the chat's FORGED_TOOL line in the same format when the marker is set to it", async () => {
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "cap-chat" },
      runOptions(scripted(line({ name: "count_rows", description: "Count CSV rows", ...COUNT_ROWS, publish: true }, "FORGED_TOOL:"), []), { marker: "FORGED_TOOL:" }));
    expect(events(result)).toEqual(["registered_private ana count_rows", "published_society ana count_rows", "adopted ana count_rows bo"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The tests run inside the run's time (verify H1), and in a debate the author is the member whose answer was kept
// (verify H2).
// ---------------------------------------------------------------------------------------------------------------

/** Spins forever after writing its pid to `spin.pid` in the sandbox root, so the test can see the subprocess stop. */
const SPIN_CODE = 'function run(input){ process.getBuiltinModule("node:fs").writeFileSync("spin.pid", String(process.pid)); while(true){} }';
const spinLine = (n: number): string => line({ name: `spin_${n}`, description: "Spins", code: SPIN_CODE, tests: [{ input: {}, expected: 1 }], publish: true });

/** A runner that ignores the signal: every run settles only after `ms`. */
const ignoringRunner = (ms: number): Runner => ({
  run: () => new Promise<JsonValue>((resolve) => setTimeout(() => resolve(1), ms)),
});

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function readPid(root: string): Promise<number | undefined> {
  const { readFileSync } = await import("node:fs");
  try {
    return Number(readFileSync(join(root, "spin.pid"), "utf8"));
  } catch {
    return undefined;
  }
}

async function waitUntil(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

const spinExecutor = (lines: number) => async (input: { subtaskId: string }) =>
  input.subtaskId === "sales"
    ? `Sales has 2 rows.${NEWLINE}${Array.from({ length: lines }, (_, i) => spinLine(i + 1)).join(NEWLINE)}`
    : "Refunds counted.";

describe("7. a tool's tests run inside the run's time (verify H1)", () => {
  it("propose with a signal: the sandbox stops the test's subprocess and the publish is refused as aborted", async () => {
    const root = mkdtempSync(join(tmpdir(), "n2-abort-"));
    const runner = createSandboxCapabilityRunner(new LocalSandbox({ mode: "local", root, inheritEnv: false }), { timeoutMs: 4_000 });
    const { plane: p } = plane({ runner });
    const ana = p.forMember("ana");
    await ana.registerPrivate(toolInput("ana/spin", "spin"), createToolSkillRecord("spin"), { code: SPIN_CODE, tests: [{ input: {}, expected: 1 }, { input: {}, expected: 1 }] });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("caller stopped")), 700);
    const started = Date.now();
    const refused = await (ana.propose as (key: string, options?: { signal?: AbortSignal }) => ReturnType<typeof ana.propose>)("ana/spin", { signal: controller.signal });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(refused).toMatchObject({ ok: false, reason: "aborted" });
    expect(!refused.ok && refused.tests?.results).toEqual([{ name: "test 1", passed: false, error: "stopped: caller stopped" }]);
    expect(p.societyCapabilityKeys).toEqual([]);
    const pid = await readPid(root);
    expect(pid).toBeGreaterThan(0);
    expect(await waitUntil(() => processGone(pid!), 3_000)).toBe(true);
  }, 20_000);

  it("maxWallClockMs: the tests stop when the run's wall clock runs out, and the lines after the cut one are not read", async () => {
    const started = Date.now();
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "cap-deadline" }, runOptions(scripted("", []), { runner: ignoringRunner(2_000) }, {
      workerProvider: undefined,
      termination: { maxWallClockMs: 1_200, perSubtaskMs: 1_000 },
      workerExecutor: spinExecutor(3),
    }));
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result.terminatedBy).toBe("maxWallClockMs:1200");
    expect(events(result)).toEqual(["registered_private ana spin_1", "publish_refused ana spin_1 aborted"]);
  }, 20_000);

  it("the caller's abort stops the tests and their subprocess, and runSociety rejects at once", async () => {
    const root = mkdtempSync(join(tmpdir(), "n2-run-abort-"));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 800);
    const started = Date.now();
    const run = runSociety("Count rows", CANDIDATES, { societyId: "cap-abort" }, runOptions(scripted("", []), {
      runner: createSandboxCapabilityRunner(new LocalSandbox({ mode: "local", root, inheritEnv: false }), { timeoutMs: 3_000 }),
    }, { workerProvider: undefined, signal: controller.signal, workerExecutor: spinExecutor(3) }));
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - started).toBeLessThan(2_500);
    const pid = await readPid(root);
    expect(pid).toBeGreaterThan(0);
    expect(await waitUntil(() => processGone(pid!), 3_000)).toBe(true);
  }, 20_000);

  it("reads at most 4 lines of one artifact and records the dropped ones", async () => {
    const tool = (n: number) => line({ name: `rows_${n}`, description: "Count CSV rows", ...COUNT_ROWS });
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "cap-cap" }, runOptions(scripted("", []), { autoPublish: false }, {
      workerProvider: undefined,
      workerExecutor: async (input) => input.subtaskId === "sales"
        ? `Sales has 2 rows.${NEWLINE}${[1, 2, 3, 4, 5, 6].map(tool).join(NEWLINE)}` : "Refunds counted.",
    }));
    expect(events(result)).toEqual([1, 2, 3, 4].map((n) => `registered_private ana rows_${n}`));
    const dropped = (result.trace.events as readonly { readonly kind: string; readonly metadata?: JsonObject }[])
      .filter((event) => event.kind === "agent.society.decision" && event.metadata?.["type"] === "society-capability-lines-dropped");
    expect(dropped.map((event) => event.metadata)).toMatchObject([{ memberId: "ana", subtaskId: "sales", read: 4, dropped: ["rows_5", "rows_6"] }]);
  });
});

describe("8. in a debate, the author is the member whose answer was kept (verify H2)", () => {
  it("bo writes the line and the judge keeps bo's answer: bo registers and publishes it, and ana adopts it", async () => {
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "cap-debate" }, runOptions(scripted("", []), {}, {
      workerProvider: undefined,
      assignmentPolicy: "debate",
      debateFanOut: 2,
      debateRounds: 1,
      debateJudge: async () => "bo",
      workerExecutor: async (input) => input.subtaskId !== "sales" ? "Refunds counted."
        : input.assignee === "bo"
          ? `bo: sales has 2 rows.${NEWLINE}${line({ name: "count_rows", description: "Count CSV rows", ...COUNT_ROWS, publish: true })}`
          : "ana: sales has 2 rows.",
    }));
    expect(result.debates?.find((debate) => debate.subtaskId === "sales")?.winner.memberId).toBe("bo");
    expect(events(result)).toEqual(["registered_private bo count_rows", "published_society bo count_rows", "adopted bo count_rows ana"]);
  });
});
