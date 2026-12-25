import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  FilePermissionStore,
  InMemoryPermissionStore,
  OmegaRuntime,
  PermissionController,
  ProviderRegistry,
  ToolRegistry,
  createPermissionApprovalHandler,
  createPermissionGuardedTool,
  defineTool,
  summarizePermissionGrant,
  type AgentSpec,
  type JsonObject,
  type PermissionGrantRecord,
  type RuntimeContext,
  type ToolApprovalRequest,
  type ToolExecutionContext,
  type ToolPermissionRequirement
} from "./index.js";

// Argument-scoped grants (doc:446, cap:123): a grant remembers the arguments it was approved for and
// covers only calls with those arguments, unless the reviewer says any arguments. A reviewer can also
// approve with edited arguments (doc:445): covered calls then run with the reviewer's arguments.

const deployProd: ToolPermissionRequirement = {
  id: "deploy.prod",
  label: "Deploy to production",
  surface: "process",
  grants: ["execute"],
  scope: "workspace",
  reason: "Ships a new version to customers.",
  risk: "high",
  duration: "until-revoked"
};

const agent: AgentSpec = {
  id: "release-bot",
  name: "Release bot",
  instructions: "Deploy.",
  model: "scripted",
  tools: ["deploy"],
  sandbox: { mode: "none" }
};

function contextFor(runId: string): RuntimeContext {
  return { runId, traceId: `trace_${runId}`, agent, sessionId: `session_${runId}`, userId: "ada" };
}

function deployRequest(version: string, callId = `call_${version}`): ToolApprovalRequest {
  return {
    id: `approval_${callId}`,
    toolName: "deploy",
    callId,
    arguments: { version },
    reason: "Deploys change what customers run.",
    risk: "high",
    annotations: { risk: "high", approval: { mode: "always" }, permissions: [deployProd] }
  };
}

async function queueAndApprove(
  controller: PermissionController,
  version: string,
  input: Parameters<PermissionController["approve"]>[1] = {}
) {
  const queued = await controller.resolveToolApproval(deployRequest(version), contextFor("run_1"));
  expect(queued.approved).toBe(false);
  const [pending] = await controller.store.listRequests({ status: "pending" });
  return controller.approve(pending!.id, input);
}

describe("argument-scoped grants", () => {
  it("covers a later call with the same arguments, and not one with other arguments", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const { grants } = await queueAndApprove(controller, "2.4.0");
    expect(grants[0]).toMatchObject({ argumentScope: "exact", arguments: { version: "2.4.0" } });
    expect((await controller.resolveToolApproval(deployRequest("2.4.0", "call_later"), contextFor("run_2"))).approved).toBe(true);
    const other = await controller.resolveToolApproval(deployRequest("9.9.9"), contextFor("run_2"));
    expect(other.approved).toBe(false);
    expect(other.reason).toMatch(/^Permission required; queued request perm_req_/);
  });

  it("compares arguments by value, not by key order", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const request = (args: JsonObject): ToolApprovalRequest => ({ ...deployRequest("x"), arguments: args });
    await controller.resolveToolApproval(request({ version: "2.4.0", region: "eu" }), contextFor("run_1"));
    const [pending] = await controller.store.listRequests({ status: "pending" });
    await controller.approve(pending!.id);
    const reordered = await controller.resolveToolApproval(request({ region: "eu", version: "2.4.0" }), contextFor("run_2"));
    expect(reordered.approved).toBe(true);
  });

  it("covers any arguments when the reviewer approves with argumentScope any", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const { grants } = await queueAndApprove(controller, "2.4.0", { argumentScope: "any" });
    expect(grants[0]!.argumentScope).toBe("any");
    expect(grants[0]!.arguments).toBeUndefined();
    expect((await controller.resolveToolApproval(deployRequest("9.9.9"), contextFor("run_2"))).approved).toBe(true);
  });

  it("keeps a grant stored before argument scopes covering any arguments", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-permission-scope-"));
    try {
      const file = path.join(dir, "tool-permissions.json");
      const legacy: PermissionGrantRecord = {
        id: "perm_grant_legacy",
        requestId: "perm_req_legacy",
        status: "active",
        toolName: "deploy",
        runId: "run_0",
        traceId: "trace_run_0",
        agentId: "release-bot",
        sessionId: "session_run_0",
        callId: "call_0",
        userId: "ada",
        duration: "until-revoked",
        permissions: [deployProd],
        grantedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z"
      };
      await writeFile(file, JSON.stringify({ requests: [], grants: [legacy] }));
      const controller = new PermissionController(new FilePermissionStore(file));
      const decision = await controller.resolveToolApproval(deployRequest("9.9.9"), contextFor("run_2"));
      expect(decision).toMatchObject({ approved: true, metadata: { permissionGrantId: "perm_grant_legacy" } });
      expect(summarizePermissionGrant((await controller.store.listGrants())[0]!)).toMatchObject({ argumentScope: "any" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("treats a stored grant with an unknown argument scope as exact, not any", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-permission-scope-"));
    try {
      const file = path.join(dir, "tool-permissions.json");
      const corrupted = {
        id: "perm_grant_typo",
        requestId: "perm_req_typo",
        status: "active",
        toolName: "deploy",
        runId: "run_0",
        traceId: "trace_run_0",
        agentId: "release-bot",
        sessionId: "session_run_0",
        callId: "call_0",
        userId: "ada",
        duration: "until-revoked",
        permissions: [deployProd],
        argumentScope: "Exact",
        arguments: { version: "2.4.0" },
        grantedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z"
      };
      await writeFile(file, JSON.stringify({ requests: [], grants: [corrupted] }));
      const controller = new PermissionController(new FilePermissionStore(file));
      expect((await controller.resolveToolApproval(deployRequest("9.9.9"), contextFor("run_2"))).approved).toBe(false);
      expect((await controller.resolveToolApproval(deployRequest("2.4.0", "call_ok"), contextFor("run_2"))).approved).toBe(true);
      expect(summarizePermissionGrant((await controller.store.listGrants({ status: "active" }))[0]!)).toMatchObject({
        argumentScope: "exact"
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("summarizes a grant's argument scope by key, never by value", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const { grants } = await queueAndApprove(controller, "2.4.0");
    const summary = summarizePermissionGrant(grants[0]!);
    expect(summary).toMatchObject({ argumentScope: "exact", argumentKeys: ["version"], approvedArgumentKeys: null });
    expect(JSON.stringify(summary)).not.toContain('"2.4.0"');
  });
});

function stagingRequest(version: string, environment: string, callId = `call_${version}_${environment}`): ToolApprovalRequest {
  return { ...deployRequest(version, callId), arguments: { version, environment } };
}

async function queueStaging(controller: PermissionController): Promise<string> {
  const queued = await controller.resolveToolApproval(stagingRequest("2.4.0", "staging"), contextFor("run_1"));
  expect(queued.approved).toBe(false);
  const [pending] = await controller.store.listRequests({ status: "pending" });
  return pending!.id;
}

describe("argument scope keys: any version, to staging only", () => {
  it("covers a later call that shares the matchKeys values with argumentScope keys, and asks about one that does not", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    await controller.approve(await queueStaging(controller), { argumentScope: "keys", matchKeys: ["environment"] });
    expect((await controller.resolveToolApproval(stagingRequest("2.4.1", "staging"), contextFor("run_2"))).approved).toBe(true);
    const prod = await controller.resolveToolApproval(stagingRequest("2.4.1", "prod"), contextFor("run_2"));
    expect(prod.approved).toBe(false);
    expect(await controller.store.listRequests({ status: "pending" })).toHaveLength(1);
    // A call that drops the matched key does not share its value.
    expect((await controller.resolveToolApproval({ ...deployRequest("2.4.1", "call_nokey"), arguments: { version: "2.4.1" } }, contextFor("run_2"))).approved).toBe(false);
  });

  it("a keys grant records its scope, the request's arguments and matchKeys, and lists them", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const { grants } = await controller.approve(await queueStaging(controller), { argumentScope: "keys", matchKeys: ["environment"] });
    expect(grants[0]).toMatchObject({ argumentScope: "keys", arguments: { version: "2.4.0", environment: "staging" }, matchKeys: ["environment"] });
    expect(summarizePermissionGrant(grants[0]!)).toMatchObject({ argumentScope: "keys", matchKeys: ["environment"] });
    expect(JSON.stringify(summarizePermissionGrant(grants[0]!))).not.toContain('"staging"');
  });

  it("refuses keys scope without matchKeys, with empty matchKeys, with a key the request does not hold (including 'constructor'), with edited arguments, and matchKeys without the keys scope; the request stays pending", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const id = await queueStaging(controller);
    const refusals: Array<[Parameters<PermissionController["approve"]>[1], RegExp]> = [
      [{ argumentScope: "keys" }, /needs matchKeys/],
      [{ argumentScope: "keys", matchKeys: [] }, /needs matchKeys/],
      [{ argumentScope: "keys", matchKeys: ["nope"] }, /does not hold|do not hold/],
      [{ argumentScope: "keys", matchKeys: ["constructor"] }, /does not hold|do not hold/],
      [{ argumentScope: "keys", matchKeys: ["environment"], arguments: { version: "2.4.1" } }, /edited arguments|cannot/],
      [{ matchKeys: ["environment"] }, /matchKeys applies only with argumentScope "keys"/]
    ];
    for (const [input, message] of refusals) await expect(controller.approve(id, input)).rejects.toThrow(message);
    await expect(controller.decide(id, { approved: false, argumentScope: "keys", matchKeys: ["environment"] })).rejects.toThrow();
    expect(await controller.store.listRequests({ status: "pending" })).toHaveLength(1);
    expect(await controller.store.listGrants({})).toEqual([]);
  });

  it("a keys grant survives a FilePermissionStore reload and still covers another version to staging", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-permission-keys-"));
    try {
      const file = path.join(dir, "tool-permissions.json");
      const first = new PermissionController(new FilePermissionStore(file));
      await first.approve(await queueStaging(first), { argumentScope: "keys", matchKeys: ["environment"] });
      const reloaded = new PermissionController(new FilePermissionStore(file));
      expect((await reloaded.resolveToolApproval(stagingRequest("2.5.0", "staging"), contextFor("run_2"))).approved).toBe(true);
      expect((await reloaded.resolveToolApproval(stagingRequest("2.5.0", "prod"), contextFor("run_2"))).approved).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("approve a queued request with edited arguments", () => {
  it("covers calls with the request's arguments and answers with the reviewer's", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const { request, grants } = await queueAndApprove(controller, "2.4.0", {
      arguments: { version: "2.4.1" },
      reviewerId: "ops-lead"
    });
    expect(request.approvedArguments).toEqual({ version: "2.4.1" });
    expect(grants[0]).toMatchObject({ argumentScope: "exact", arguments: { version: "2.4.0" }, approvedArguments: { version: "2.4.1" } });
    const covered = await controller.resolveToolApproval(deployRequest("2.4.0", "call_retry"), contextFor("run_2"));
    expect(covered).toMatchObject({ approved: true, arguments: { version: "2.4.1" }, reviewerId: "ops-lead" });
    expect(summarizePermissionGrant(grants[0]!)).toMatchObject({ approvedArgumentKeys: ["version"] });
  });

  it("refuses edited arguments on a rejection, with argumentScope any, or when they are not an object", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    await controller.resolveToolApproval(deployRequest("2.4.0"), contextFor("run_1"));
    const [pending] = await controller.store.listRequests({ status: "pending" });
    await expect(controller.decide(pending!.id, { approved: false, arguments: { version: "2.4.1" } })).rejects.toThrow(
      /arguments apply only to an approval/
    );
    await expect(controller.approve(pending!.id, { arguments: { version: "2.4.1" }, argumentScope: "any" })).rejects.toThrow(
      /cannot cover any arguments/
    );
    await expect(controller.approve(pending!.id, { arguments: ["2.4.1"] as unknown as JsonObject })).rejects.toThrow(
      /must be a JSON object/
    );
    expect((await controller.store.getRequest(pending!.id))!.status).toBe("pending");
  });

  it("runs the edited call when the runtime asks the controller again", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const ran: JsonObject[] = [];
    let turn = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: "scripted",
        supports: ["text"],
        async generate() {
          turn += 1;
          return turn % 2 === 1
            ? { content: "", toolCalls: [{ id: `call_${turn}`, name: "deploy", arguments: { version: "2.4.0" } }] }
            : { content: "Done." };
        }
      }),
      tools: new ToolRegistry({ validateInput: true }).register(
        defineTool({
          name: "deploy",
          description: "Deploy a version.",
          inputSchema: { type: "object", properties: { version: { type: "string" } }, required: ["version"] },
          annotations: { risk: "high", approval: { mode: "always" }, permissions: [deployProd] },
          execute: (input: JsonObject) => {
            ran.push({ version: input.version ?? null });
            return { deployed: input.version ?? null };
          }
        })
      ),
      approveTool: createPermissionApprovalHandler(controller)
    });
    const first = await runtime.run(agent, { input: "Deploy 2.4.0.", userId: "ada" });
    expect(first.toolResults[0]!.ok).toBe(false);
    const [pending] = await controller.store.listRequests({ status: "pending" });
    await controller.approve(pending!.id, { arguments: { version: "2.4.1" } });
    const second = await runtime.run(agent, { input: "Deploy 2.4.0.", userId: "ada" });
    expect(ran).toEqual([{ version: "2.4.1" }]);
    expect(second.toolResults[0]).toMatchObject({ ok: true, metadata: { approval: { argumentsEdited: true } } });
  });

  it("runs an edited call once through a guarded tool that shares the handler's controller", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const ran: JsonObject[] = [];
    let turn = 0;
    const deploy = defineTool({
      name: "deploy",
      description: "Deploy a version.",
      inputSchema: { type: "object", properties: { version: { type: "string" } }, required: ["version"] },
      annotations: { risk: "high", approval: { mode: "always" }, permissions: [deployProd] },
      execute: (input: JsonObject) => {
        ran.push({ version: input.version ?? null });
        return { deployed: input.version ?? null };
      }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: "scripted",
        supports: ["text"],
        async generate() {
          turn += 1;
          return turn % 2 === 1
            ? { content: "", toolCalls: [{ id: `call_${turn}`, name: "deploy", arguments: { version: "2.4.0" } }] }
            : { content: "Done." };
        }
      }),
      tools: new ToolRegistry({ validateInput: true }).register(createPermissionGuardedTool(deploy, controller)),
      approveTool: createPermissionApprovalHandler(controller)
    });
    expect((await runtime.run(agent, { input: "Deploy 2.4.0.", userId: "ada" })).toolResults[0]!.ok).toBe(false);
    const [pending] = await controller.store.listRequests({ status: "pending" });
    await controller.approve(pending!.id, { arguments: { version: "2.4.1" } });

    const second = await runtime.run(agent, { input: "Deploy 2.4.0.", userId: "ada" });
    expect(second.toolResults[0]).toMatchObject({ ok: true, metadata: { approval: { argumentsEdited: true } } });
    expect(ran).toEqual([{ version: "2.4.1" }]);
    expect(await controller.store.listRequests({ status: "pending" })).toEqual([]);
  });

  it("covers a later call made with the edited arguments themselves", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    await queueAndApprove(controller, "2.4.0", { arguments: { version: "2.4.1" } });
    const direct = await controller.resolveToolApproval(deployRequest("2.4.1", "call_direct"), contextFor("run_2"));
    expect(direct).toMatchObject({ approved: true, arguments: { version: "2.4.1" } });
    expect((await controller.resolveToolApproval(deployRequest("9.9.9"), contextFor("run_2"))).approved).toBe(false);
  });

  it("makes a permission-guarded tool fail closed on a grant with edited arguments", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    let ran = 0;
    const guarded = createPermissionGuardedTool(
      defineTool({
        name: "deploy",
        description: "Deploy a version.",
        inputSchema: { type: "object", properties: { version: { type: "string" } } },
        annotations: { risk: "high", approval: { mode: "always" }, permissions: [deployProd] },
        execute: () => {
          ran += 1;
          return { deployed: true };
        }
      }),
      controller
    );
    const toolContext = { ...contextFor("run_1"), callId: "call_1" } as unknown as ToolExecutionContext;
    await expect(guarded.execute({ version: "2.4.0", callId: "call_1" }, toolContext)).rejects.toThrow(/queued request/);
    const [pending] = await controller.store.listRequests({ status: "pending" });
    await controller.approve(pending!.id, { arguments: { version: "2.4.1" } });
    await expect(guarded.execute({ version: "2.4.0", callId: "call_2" }, toolContext)).rejects.toThrow(
      /approves edited arguments that this call does not carry/
    );
    expect(ran).toBe(0);
    await guarded.execute({ version: "2.4.1", callId: "call_3" }, toolContext);
    expect(ran).toBe(1);
  });
});

// ---- argument scope pattern (KI-253): glob on strings, closed range on numbers, fail-closed ----

type PatternDecision = Record<string, unknown>;
type PatternTarget = Parameters<PermissionController["approve"]>[1];

function patternRequest(args: Record<string, unknown>, callId: string): ToolApprovalRequest {
  return { ...deployRequest("x", callId), arguments: args as JsonObject };
}

let patternCalls = 0;
function nextCallId(): string {
  patternCalls += 1;
  return `call_pattern_${patternCalls}`;
}

async function queuePattern(controller: PermissionController, args: Record<string, unknown>): Promise<string> {
  const queued = await controller.resolveToolApproval(patternRequest(args, nextCallId()), contextFor("run_1"));
  expect(queued.approved).toBe(false);
  const pending = await controller.store.listRequests({ status: "pending" });
  return pending[pending.length - 1]!.id;
}

/** Approves with the pattern decision; a decide refusal reads as "not covered" (null), so BASE fails by assertion. */
async function approvePattern(
  args: Record<string, unknown>,
  matchPatterns: unknown,
  extra: PatternDecision = {}
): Promise<PermissionController | null> {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const id = await queuePattern(controller, args);
  try {
    await controller.approve(id, { argumentScope: "pattern", matchPatterns, ...extra } as unknown as PatternTarget);
  } catch {
    return null;
  }
  return controller;
}

async function covered(controller: PermissionController | null, args: Record<string, unknown>): Promise<boolean> {
  if (controller === null) return false;
  try {
    return (await controller.resolveToolApproval(patternRequest(args, nextCallId()), contextFor("run_2"))).approved;
  } catch {
    return false;
  }
}

async function refusalLeavesPending(
  args: Record<string, unknown>,
  decision: PatternDecision,
  approved = true
): Promise<boolean> {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const id = await queuePattern(controller, args);
  let refused = false;
  try {
    await controller.decide(id, { approved, ...decision } as unknown as Parameters<PermissionController["decide"]>[1]);
  } catch (error) {
    refused = /nothing was decided/.test(String((error as Error).message));
  }
  const pending = await controller.store.listRequests({ status: "pending" });
  const grants = await controller.store.listGrants({});
  return refused && pending.length === 1 && grants.length === 0;
}

const versionArgs = { version: "2.4.0", environment: "staging" };
const glob = (text: string) => ({ glob: text });

describe("argument scope pattern", () => {
  it("rule 3: glob 2.* covers a string 2.4.1 and not look-alike strings or non-strings", async () => {
    const c = await approvePattern(versionArgs, { version: glob("2.*") });
    expect(await covered(c, { version: "2.4.1", environment: "staging" })).toBe(true);
    for (const bad of ["20.1", "2.", "3.0", "2", "2/4", "2.4.1 x", "2.4.1\n", ["2.4.1"], 2.41, null, true, { v: "2.4.1" }]) {
      expect(await covered(c, { version: bad, environment: "staging" })).toBe(false);
    }
  });

  it("rule 1: an added key or a dropped key is not covered", async () => {
    const c = await approvePattern(versionArgs, { version: glob("2.*") });
    expect(await covered(c, { version: "2.4.1", environment: "staging" })).toBe(true);
    expect(await covered(c, { version: "2.4.1", environment: "staging", force: true })).toBe(false);
    expect(await covered(c, { version: "2.4.1" })).toBe(false);
    expect(await covered(c, { environment: "staging" })).toBe(false);
  });

  it("rule 2: a key outside matchPatterns must equal the request's value", async () => {
    const c = await approvePattern(versionArgs, { version: glob("2.*") });
    expect(await covered(c, { version: "2.9.9", environment: "staging" })).toBe(true);
    expect(await covered(c, { version: "2.9.9", environment: "prod" })).toBe(false);
    expect(await covered(c, { version: "2.9.9", environment: ["staging"] })).toBe(false);
  });

  it("rule 2: the exact request itself stays covered", async () => {
    const c = await approvePattern(versionArgs, { version: glob("2.*") });
    expect(await covered(c, versionArgs)).toBe(true);
  });

  it("rule 4: range 0..150 covers 0, 150 and 40 and not 150.01, -1, '120', NaN, Infinity, bigint, null", async () => {
    const c = await approvePattern({ amount: 40, orderId: "A1" }, { amount: { min: 0, max: 150 } });
    for (const ok of [0, 150, 40, 99.5]) expect(await covered(c, { amount: ok, orderId: "A1" })).toBe(true);
    for (const bad of [150.01, -1, "120", Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, BigInt(120), null, [120], true]) {
      expect(await covered(c, { amount: bad, orderId: "A1" })).toBe(false);
    }
    expect(await covered(c, { amount: 100, orderId: "A2" })).toBe(false);
    expect(await covered(c, { amount: 100 })).toBe(false);
  });

  it("rules 6 and 8: reports/*.csv covers q3.csv and not traversal, nested, backslash, encoded or dot-only names", async () => {
    const c = await approvePattern({ path: "reports/q1.csv" }, { path: glob("reports/*.csv") });
    expect(await covered(c, { path: "reports/q3.csv" })).toBe(true);
    expect(await covered(c, { path: "reports/a-b_c+d.v2.csv" })).toBe(true);
    for (const bad of [
      "reports/../x.csv",
      "reports/..",
      "reports/a/b.csv",
      "reports\\..\\x.csv",
      "reports/%2e%2e.csv",
      "reports/.csv",
      "reports/a b.csv",
      "reports/a\tb.csv",
      "reports/\u00E9.csv",
      "reports/q3.CSV",
      "Reports/q3.csv"
    ]) {
      expect(await covered(c, { path: bad })).toBe(false);
    }
  });

  it("rule 9: staging-* does not cover fullwidth, Cyrillic, zero-width or bidi look-alikes", async () => {
    const c = await approvePattern({ env: "staging-us" }, { env: glob("staging-*") });
    expect(await covered(c, { env: "staging-eu" })).toBe(true);
    for (const bad of ["\uFF45u", "st\u0430ging-eu", "staging-eu\u200B", "staging-eu\u202E", "staging-\u200Beu", "\uFF53taging-eu", "staging-\uFF45u"]) {
      expect(await covered(c, { env: bad })).toBe(false);
    }
  });

  it("rule 9: café-* does not cover a decomposed accent", async () => {
    const c = await approvePattern({ shop: "caf\u00E9-us" }, { shop: glob("caf\u00E9-*") });
    expect(await covered(c, { shop: "caf\u00E9-eu" })).toBe(true);
    expect(await covered(c, { shop: "cafe\u0301-eu" })).toBe(false);
    expect(await covered(c, { shop: "cafe-eu" })).toBe(false);
  });

  it("rule 6: * matches one or more characters and nothing outside [A-Za-z0-9._+-]", async () => {
    const c = await approvePattern({ v: "a-1" }, { v: glob("a-*") });
    expect(await covered(c, { v: "a-1" })).toBe(true);
    expect(await covered(c, { v: "a-Z9._+-" })).toBe(true);
    for (const bad of ["a-", "a-%41", "a-1/2", "a-1\\2", "a-1 2", "a-1\u0000", "a-\u00E9", "A-1", "a-1;rm", "a-1*"]) {
      expect(await covered(c, { v: bad })).toBe(false);
    }
  });

  it("rule 6: other characters match themselves, case-sensitively, and a star in the middle or twice works", async () => {
    const c = await approvePattern({ f: "v1.x-a.tgz" }, { f: glob("v*.x-*.tgz") });
    expect(await covered(c, { f: "v22.x-b9.tgz" })).toBe(true);
    expect(await covered(c, { f: "v.x-b.tgz" })).toBe(false);
    expect(await covered(c, { f: "v2.x-.tgz" })).toBe(false);
    expect(await covered(c, { f: "V2.x-b.tgz" })).toBe(false);
    expect(await covered(c, { f: "v2.x-b.tgz.extra" })).toBe(false);
    expect(await covered(c, { f: "v2yx-b.tgz" })).toBe(false);
  });

  it("rule 8: reports/* does not cover reports/.. or reports/.env, glob * does not cover . or .., and reports/.* covers reports/.env", async () => {
    const star = await approvePattern({ p: "reports/a" }, { p: glob("reports/*") });
    expect(await covered(star, { p: "reports/b" })).toBe(true);
    expect(await covered(star, { p: "reports/.." })).toBe(false);
    expect(await covered(star, { p: "reports/." })).toBe(false);
    expect(await covered(star, { p: "reports/.env" })).toBe(false);
    expect(await covered(star, { p: "reports/x/../y" })).toBe(false);
    const bare = await approvePattern({ p: "a" }, { p: glob("*") });
    expect(await covered(bare, { p: "b" })).toBe(true);
    expect(await covered(bare, { p: "." })).toBe(false);
    expect(await covered(bare, { p: ".." })).toBe(false);
    expect(await covered(bare, { p: ".env" })).toBe(false);
    const dot = await approvePattern({ p: "reports/.a" }, { p: glob("reports/.*") });
    expect(await covered(dot, { p: "reports/.env" })).toBe(true);
    expect(await covered(dot, { p: "reports/.." })).toBe(false);
    expect(await covered(dot, { p: "reports/." })).toBe(false);
  });

  it("rule 8: a dot or dot-dot segment is never covered, whatever the glob says", async () => {
    const c = await approvePattern({ p: "a/q/b" }, { p: glob("a/*/b") });
    expect(await covered(c, { p: "a/x/b" })).toBe(true);
    expect(await covered(c, { p: "a/../b" })).toBe(false);
    expect(await covered(c, { p: "a/./b" })).toBe(false);
    const literal = await approvePattern({ p: "a/b" }, { p: glob("a/../b") });
    // The request itself ("a/b") does not satisfy a glob naming "..", so the decision is refused (rule 13).
    expect(literal).toBeNull();
  });

  it("rule 3: a glob with no star matches only its exact text, and the 1024-unit value cap holds", async () => {
    const c = await approvePattern({ v: "a-1" }, { v: glob("a-*") });
    expect(await covered(c, { v: `a-${"b".repeat(1022)}` })).toBe(true);
    expect(await covered(c, { v: `a-${"b".repeat(1023)}` })).toBe(false);
    expect(await covered(c, { v: `a-${"b".repeat(5000)}` })).toBe(false);
    const fixed = await approvePattern({ v: "abc" }, { v: glob("abc") });
    expect(await covered(fixed, { v: "abc" })).toBe(true);
    expect(await covered(fixed, { v: "abd" })).toBe(false);
  });

  it("rule 10: a 1025-unit value asks, a 257-unit glob is refused, and a backtracking glob over 1024 a's returns not covered", async () => {
    const c = await approvePattern({ v: "a-1" }, { v: glob("a-*") });
    expect(await covered(c, { v: "a-1" })).toBe(true);
    const asked = await c!.resolveToolApproval(patternRequest({ v: `a-${"x".repeat(1023)}` }, nextCallId()), contextFor("run_2"));
    expect(asked.approved).toBe(false);
    expect(await approvePattern({ v: "a-1" }, { v: glob(`a-${"a".repeat(255)}`) })).toBeNull();
    expect(await approvePattern({ v: "a" }, { v: glob("a".repeat(256)) })).toBeNull();
    const evil = await approvePattern({ v: "1a1a1a1a1a1a1a1a1b" }, { v: glob("*a*a*a*a*a*a*a*a*b") });
    expect(evil).not.toBeNull();
    expect(await covered(evil, { v: "2a2a2a2a2a2a2a2a2b" })).toBe(true);
    expect(await covered(evil, { v: "a".repeat(1024) })).toBe(false);
    const g = await approvePattern({ v: "a".repeat(20) + "b" }, { v: glob("a*a*a*a*a*a*a*a*b") });
    expect(await covered(g, { v: `${"a".repeat(20)}b` })).toBe(true);
    expect(await covered(g, { v: "a".repeat(1024) })).toBe(false);
    expect(await covered(g, { v: `${"a".repeat(1023)}b` })).toBe(true);
  });

  it("rule 10: a 256-unit glob is accepted and a 257-unit glob is refused, request pending", async () => {
    const ok = `${"a".repeat(255)}*`;
    const c = await approvePattern({ v: `${"a".repeat(255)}1` }, { v: glob(ok) });
    expect(await covered(c, { v: `${"a".repeat(255)}2` })).toBe(true);
    expect(await refusalLeavesPending({ v: `${"a".repeat(256)}1` }, { argumentScope: "pattern", matchPatterns: { v: glob(`${"a".repeat(256)}*`) } })).toBe(true);
  });

  it("rule 7: reserved and malformed globs are refused at decide time, request stays pending", async () => {
    const ok = await approvePattern({ v: "a-1" }, { v: glob("a-*") });
    expect(await covered(ok, { v: "a-2" })).toBe(true);
    const bad = ["a-?", "a-[1]", "a-]", "a-{1,2}", "a-}", "a-!", "a\\-*", "a-**", "**", "", "a-\u0007*", "a-\u200B*", "a-\u202E*", "\uFF45-*", "cafe\u0301-*"];
    for (const text of bad) {
      expect(await refusalLeavesPending({ v: "a-1", w: "\uFF45-1", x: "cafe\u0301-1", y: "a-**", z: "a-?" }, { argumentScope: "pattern", matchPatterns: { v: glob(text) } })).toBe(true);
    }
  });

  it("rule 11: pattern needs an own non-empty matchPatterns, which belongs to pattern alone; refusals leave the request pending", async () => {
    const good = { version: glob("2.*") };
    expect(await covered(await approvePattern(versionArgs, good), { version: "2.5.0", environment: "staging" })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern" })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: {} })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: "version" })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: [glob("2.*")] })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: null })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { matchPatterns: good })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "exact", matchPatterns: good })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "any", matchPatterns: good })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "keys", matchKeys: ["environment"], matchPatterns: good })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: good }, false)).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: good, arguments: { version: "2.4.1", environment: "staging" } })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: good, matchKeys: ["environment"] })).toBe(true);
  });

  it("rule 11: an unknown scope is refused with the four-scope sentence", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const id = await queuePattern(controller, versionArgs);
    await expect(controller.approve(id, { argumentScope: "glob" } as unknown as PatternTarget)).rejects.toThrow(
      /must be "exact", "any", "keys" or "pattern"/
    );
    await controller.approve(id, { argumentScope: "pattern", matchPatterns: { version: glob("2.*") } } as unknown as PatternTarget);
    expect(await controller.store.listGrants({})).toHaveLength(1);
  });

  it("rule 12: a matchPatterns key the request does not hold, or __proto__, constructor, prototype, is refused", async () => {
    expect(await covered(await approvePattern(versionArgs, { version: glob("2.*") }), { version: "2.1.0", environment: "staging" })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: { nope: glob("2.*") } })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: { version: glob("2.*"), nope: glob("a*") } })).toBe(true);
    for (const name of ["constructor", "prototype", "toString"]) {
      expect(await refusalLeavesPending({ ...versionArgs, [name]: "x1" }, { argumentScope: "pattern", matchPatterns: { [name]: glob("x*") } })).toBe(true);
    }
    const proto = JSON.parse('{"__proto__": {"glob": "x*"}}') as unknown;
    expect(await refusalLeavesPending({ ...versionArgs, ["__proto__"]: "x1" }, { argumentScope: "pattern", matchPatterns: proto })).toBe(true);
  });

  it("rule 13: the request's own value must satisfy its pattern; a pattern that does not cover the request is refused", async () => {
    expect(await covered(await approvePattern({ version: "2.4.0", amount: 40 }, { version: glob("2.*"), amount: { min: 0, max: 150 } }), { version: "2.0.1", amount: 150 })).toBe(true);
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: { version: glob("3.*") } })).toBe(true);
    expect(await refusalLeavesPending({ amount: 40 }, { argumentScope: "pattern", matchPatterns: { amount: { min: 50, max: 150 } } })).toBe(true);
    expect(await refusalLeavesPending({ amount: 40 }, { argumentScope: "pattern", matchPatterns: glob("4*") })).toBe(true);
    expect(await refusalLeavesPending({ amount: 40 }, { argumentScope: "pattern", matchPatterns: { amount: glob("4*") } })).toBe(true);
    expect(await refusalLeavesPending({ version: "2.4.0" }, { argumentScope: "pattern", matchPatterns: { version: { min: 0, max: 5 } } })).toBe(true);
    expect(await refusalLeavesPending({ version: "2.4.0" }, { argumentScope: "pattern", matchPatterns: { version: "2.*" } })).toBe(true);
  });

  it("rule 14: a range needs own finite min and max with min <= max and no other fields", async () => {
    expect(await covered(await approvePattern({ amount: 40 }, { amount: { min: 40, max: 40 } }), { amount: 40 })).toBe(true);
    const bad: unknown[] = [
      { min: 0 },
      { max: 150 },
      { min: 150, max: 0 },
      { min: "0", max: 150 },
      { min: 0, max: "150" },
      { min: 0, max: Number.POSITIVE_INFINITY },
      { min: Number.NEGATIVE_INFINITY, max: 150 },
      { min: Number.NaN, max: 150 },
      { min: 0, max: 150, step: 5 },
      { min: 0, max: 150, glob: "4*" },
      { glob: "4*", min: 0 },
      { glob: "4*", extra: 1 },
      {},
      { glob: 4 },
      { glob: null },
      [],
      null
    ];
    for (const pattern of bad) {
      expect(await refusalLeavesPending({ amount: 40 }, { argumentScope: "pattern", matchPatterns: { amount: pattern } })).toBe(true);
    }
  });

  it("rule 15: inherited matchPatterns, glob, min or max are not read; the decision is refused and the request stays pending", async () => {
    const inheritedAll = Object.create({ version: glob("2.*") }) as Record<string, unknown>;
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: inheritedAll })).toBe(true);
    const inheritedGlob = { version: Object.create({ glob: "2.*" }) as unknown };
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: inheritedGlob })).toBe(true);
    const inheritedBounds = { amount: Object.create({ min: 0, max: 150 }) as unknown };
    expect(await refusalLeavesPending({ amount: 40 }, { argumentScope: "pattern", matchPatterns: inheritedBounds })).toBe(true);
    const inheritedDecision = Object.create({ matchPatterns: { version: glob("2.*") } }) as Record<string, unknown>;
    inheritedDecision.argumentScope = "pattern";
    expect(await refusalLeavesPending(versionArgs, inheritedDecision)).toBe(true);
    const ownBounds = { amount: Object.assign(Object.create({ max: 150 }) as object, { min: 0 }) };
    expect(await refusalLeavesPending({ amount: 40 }, { argumentScope: "pattern", matchPatterns: ownBounds })).toBe(true);
    expect(await covered(await approvePattern({ amount: 40 }, { amount: { min: 0, max: 150 } }), { amount: 41 })).toBe(true);
  });

  it("rule 15: an unreadable matchPatterns (throwing proxy) is refused at decide time and leaves the request pending", async () => {
    const hostile = new Proxy({}, {
      getOwnPropertyDescriptor() { throw new Error("boom"); },
      get() { throw new Error("boom"); },
      has() { throw new Error("boom"); },
      ownKeys() { throw new Error("boom"); }
    });
    expect(await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: hostile })).toBe(true);
    expect(await covered(await approvePattern(versionArgs, { version: glob("2.*") }), { version: "2.2.2", environment: "staging" })).toBe(true);
  });

  it("a pattern grant records scope, the request's arguments and matchPatterns, and lists names and kinds only", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const id = await queuePattern(controller, { version: "2.4.0", amount: 40, orderId: "A1" });
    const approved = await controller
      .approve(id, {
        argumentScope: "pattern",
        matchPatterns: { version: glob("2.*"), amount: { min: 0, max: 150 } }
      } as unknown as PatternTarget)
      .catch(() => null);
    expect(approved).not.toBeNull();
    const grants = approved?.grants ?? [];
    expect(grants[0]).toMatchObject({
      argumentScope: "pattern",
      arguments: { version: "2.4.0", amount: 40, orderId: "A1" },
      matchPatterns: { version: glob("2.*"), amount: { min: 0, max: 150 } }
    });
    const summary = summarizePermissionGrant(grants[0] as PermissionGrantRecord);
    expect(summary).toMatchObject({ argumentScope: "pattern", matchPatterns: { version: "glob", amount: "range" } });
    const text = JSON.stringify(summary);
    for (const leak of ["2.*", "150", '"2.4.0"', "A1"]) expect(text).not.toContain(leak);
  });

  it("a pattern grant survives a FilePermissionStore reload, keeps its scope and still covers an in-pattern call only", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-permission-pattern-"));
    try {
      const file = path.join(dir, "tool-permissions.json");
      const first = new PermissionController(new FilePermissionStore(file));
      const id = await queuePattern(first, versionArgs);
      const approved = await first
        .approve(id, { argumentScope: "pattern", matchPatterns: { version: glob("2.*") } } as unknown as PatternTarget)
        .catch(() => null);
      expect(approved).not.toBeNull();
      const reloaded = new PermissionController(new FilePermissionStore(file));
      expect(summarizePermissionGrant((await reloaded.store.listGrants({ status: "active" }))[0]!)).toMatchObject({ argumentScope: "pattern" });
      expect(await covered(reloaded, { version: "2.5.0", environment: "staging" })).toBe(true);
      expect(await covered(reloaded, { version: "3.5.0", environment: "staging" })).toBe(false);
      expect(await covered(reloaded, { version: "2.5.0", environment: "prod" })).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rule 5 (stored, well-formed): a hand-crafted stored pattern grant covers an in-pattern call", async () => {
    const controller = await storedPatternController({ version: glob("2.*") });
    expect(await covered(controller, { version: "2.9.1", environment: "staging" })).toBe(true);
    expect(await covered(controller, { version: "3.0.0", environment: "staging" })).toBe(false);
    expect(await covered(controller, { version: "2.9.1", environment: "prod" })).toBe(false);
    expect(await covered(controller, { version: "2.9.1", environment: "staging", force: true })).toBe(false);
  });

  it("CONTROL rule 5: a stored pattern grant with a malformed pattern covers only the exact request", async () => {
    const malformed: unknown[] = [
      { version: { glob: "2.*", min: 0, max: 5 } },
      { version: { glob: "2.*", extra: 1 } },
      { version: { glob: "2.?" } },
      { version: { glob: "2.**" } },
      { version: { glob: "" } },
      { version: { min: 0 } },
      { version: { min: 5, max: 0 } },
      { version: "2.*" },
      { version: null },
      {},
      null,
      "version",
      ["version"]
    ];
    for (const matchPatterns of malformed) {
      const controller = await storedPatternController(matchPatterns);
      expect(await covered(controller, versionArgs)).toBe(true);
      expect(await covered(controller, { version: "2.4.1", environment: "staging" })).toBe(false);
      expect(await covered(controller, { version: "9", environment: "staging" })).toBe(false);
    }
    const missing = await storedPatternController(undefined);
    expect(await covered(missing, versionArgs)).toBe(true);
    expect(await covered(missing, { version: "2.4.1", environment: "staging" })).toBe(false);
  });
});

const patternTempDirs: string[] = [];
afterAll(async () => {
  for (const dir of patternTempDirs) await rm(dir, { recursive: true, force: true });
});

async function storedPatternController(matchPatterns: unknown, extra: Record<string, unknown> = {}): Promise<PermissionController> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-permission-pattern-stored-"));
  const file = path.join(dir, "tool-permissions.json");
  const stored: Record<string, unknown> = {
    id: "perm_grant_pattern",
    requestId: "perm_req_pattern",
    status: "active",
    toolName: "deploy",
    runId: "run_0",
    traceId: "trace_run_0",
    agentId: "release-bot",
    sessionId: "session_run_0",
    callId: "call_0",
    userId: "ada",
    duration: "until-revoked",
    permissions: [deployProd],
    argumentScope: "pattern",
    arguments: versionArgs,
    grantedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  if (matchPatterns !== undefined) stored.matchPatterns = matchPatterns;
  Object.assign(stored, extra);
  await writeFile(file, JSON.stringify({ requests: [], grants: [stored] }));
  const controller = new PermissionController(new FilePermissionStore(file));
  patternTempDirs.push(dir);
  return controller;
}

// KI-253 follow-up (#15711): the findings of #15626's adversarial review. F1's pollution cases are in
// pollution-red/ppoll-grants-args.test.ts and the CLI's in packages/cli/src/permissions-command.test.ts.
describe("argument scope pattern: follow-up (#15711)", () => {
  const amountArgs = { amount: 40, orderId: "A1" };
  const range = { amount: { min: 0, max: 150 } };

  it("CONTROL F1: a range grant without pollution covers 100 and refuses 151 and the string \"999999\"", async () => {
    const c = await approvePattern(amountArgs, range);
    expect(await covered(c, { amount: 100, orderId: "A1" })).toBe(true);
    expect(await covered(c, { amount: 151, orderId: "A1" })).toBe(false);
    expect(await covered(c, { amount: "999999", orderId: "A1" })).toBe(false);
  });

  it("CONTROL F1: a glob grant matches as before", async () => {
    const c = await approvePattern(versionArgs, { version: glob("2.*") });
    expect(await covered(c, { version: "2.4.1", environment: "staging" })).toBe(true);
    expect(await covered(c, { version: "3.0.0", environment: "staging" })).toBe(false);
  });

  it("F3: the refusal of a malformed pattern names the accepted glob forms, and a glob with two stars is accepted", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const id = await queuePattern(controller, versionArgs);
    const message = await controller
      .approve(id, { argumentScope: "pattern", matchPatterns: { version: glob("2.?") } } as unknown as PatternTarget)
      .then(() => "approved", (error: unknown) => String((error as Error).message));
    expect(message).toMatch(/nothing was decided\.$/);
    expect(message).not.toContain("one `*`");
    expect(message).toContain("`*` matches one or more of A-Za-z0-9._+-, and a glob may hold several");
    const c = await approvePattern(versionArgs, { version: glob("*.*") });
    expect(await covered(c, { version: "3.0.1", environment: "staging" })).toBe(true);
  });

  it("F4: a stored pattern grant that also carries approvedArguments covers no call, as decide refuses that combination", async () => {
    expect(
      await refusalLeavesPending(versionArgs, { argumentScope: "pattern", matchPatterns: { version: glob("2.*") }, arguments: { version: "9.9.9", environment: "production" } })
    ).toBe(true);
    const c = await storedPatternController({ version: glob("2.*") }, { approvedArguments: { version: "9.9.9", environment: "production" } });
    expect(await covered(c, versionArgs)).toBe(false);
    expect(await covered(c, { version: "2.4.1", environment: "staging" })).toBe(false);
    expect(await covered(c, { version: "9.9.9", environment: "production" })).toBe(false);
  });

  it("CONTROL F4: the same stored pattern grant without approvedArguments covers the request and a call that fits", async () => {
    const c = await storedPatternController({ version: glob("2.*") });
    expect(await covered(c, versionArgs)).toBe(true);
    expect(await covered(c, { version: "2.4.1", environment: "staging" })).toBe(true);
    expect(await covered(c, { version: "9.9.9", environment: "production" })).toBe(false);
  });
});

describe("a permission decision that is not a boolean", () => {
  const pending = async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const request = await controller.requestFromToolApproval(
      { id: "approval-1", toolName: "deploy", callId: "call-1", arguments: { version: "1" }, reason: "Ships a version." },
      { runId: "run-1", sessionId: "session-1", traceId: "trace-1", agent } as unknown as RuntimeContext
    );
    return { controller, id: request.id };
  };

  it("a no in words rejects the request and leaves no grant", async () => {
    const { controller, id } = await pending();
    const decided = await controller.decide(id, { approved: "false" as never });
    expect(decided).toMatchObject({ request: { status: "rejected" }, grants: [] });
    expect(await controller.store.listGrants()).toEqual([]);
  });

  it("a yes in words approves it, and anything else is refused with the request still pending", async () => {
    const { controller, id } = await pending();
    await expect(controller.decide(id, { approved: {} as never })).rejects.toThrow("Pass approved: true or approved: false.");
    expect(await controller.store.listRequests({ status: "pending" })).toHaveLength(1);
    expect((await controller.decide(id, { approved: "yes" as never })).grants).toHaveLength(1);
  });
});
