/**
 * PPOLL-GRANTS: the three readers that decide grants read a tool's annotations, its approval policy
 * and permissions, the guard's options and a skill listing's grants through the prototype chain. With a field set on
 * Object.prototype, and no own property of that name where the code reads it, at 706c56c75 and at 286883c47:
 *
 * 1. the permission guard (permissions.ts `toolPermissionEnforcementReason`, behind `createPermissionGuardedTool`): an
 *    inherited `approval: { mode: "never" }` let a destructive or high-risk tool run with no grant (also from a `vm`
 *    context's Object.prototype); an inherited guard `mode: "all-permissions"` let a destructive tool run with no grant;
 *    an inherited `mode: "never"` did the same in `"all-permissions"` mode for a tool whose approval policy names only a
 *    reason; an inherited `approvalRiskThreshold: "critical"` let a high-risk tool run with no grant; an inherited
 *    `annotations` object, `destructive` or `risk` made a tool that declares none ask for one; an inherited `reason`
 *    (the guard's option or the policy's) replaced every request's reason, and an inherited `approval` reason or
 *    `permissions` list the reason recorded in `"all-permissions"` mode;
 * 2. the controller (permissions.ts `createPermissionRequestRecord`, `mostRestrictiveDuration`, `grantCoversApproval`,
 *    `grantHasPermissions`, `permissionIdsKey`, the listings and the handler's refusal): an inherited `permissions` list
 *    was asked for on the request, and its `until-revoked` duration made the reviewer's one-call approval cover the same
 *    call in every later run, through the guard, through the runtime's approval handler and through the runtime (an
 *    inherited `annotations` object for a tool with none); an inherited `duration` did the same for a permission that
 *    declares none; an inherited `id` let a grant for a permission with no id cover a declared one, folded a call into a
 *    request for another id, and was listed; an inherited `risk` and `evidence` were recorded on the request; an approval
 *    request built directly took an inherited reason and `annotations` object;
 * 3. the skill capability gate (skill-capability-gate.ts): an inherited `grants` list made a declaration the gate cannot
 *    read pass as declaring nothing (also from a `vm` context's Object.prototype), and an inherited `exec` or `network`
 *    granted a surface the skill listing left out;
 * 4. the registry's repeat-policy warning (tool-guards.ts): an inherited `readOnly` and `idempotent` silenced the warning
 *    for a tool whose repeat guard the tool loop keeps off, and an inherited `repeatPolicy` warned about every tool;
 * 5. a Proxy: a get-trap Proxy's own answer is honoured in all three readers (a read that took only own properties would
 *    lose it and fail open), and an answer that may be Object.prototype's (a forwarding Proxy's, or any answer under an
 *    accessor) takes the restrictive value: a grant asked for, under either guard mode when the mode is undetermined, and
 *    at any threshold when the risk is (the request then says the risk is undetermined); for an undetermined list or
 *    permission id, a request for no permission, with a per-call grant that covers the call it was approved for and no
 *    other (in an in-memory and a file store), and coverage by a per-call grant only, also when an older standing grant
 *    comes first or holds the id; a per-call grant for an undetermined duration; refusal of undetermined enforcement options (RUNTIME-OPTS-b/249); no folding by an
 *    undetermined id; a declaration the gate cannot read; a listing's grant not given; the warning kept;
 * 6. controls: own fields, a class's getters, an `Object.create` base and `vm`-context objects on a clean prototype, and
 *    a permission list with a `null` entry;
 * 7. traces: every inherited read these three files make on every path, by field and function, each path run to its end.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again, or, for an undetermined field, the restrictive one. At 286883c47 (PPOLL-ANNOT) and at
 * 706c56c75 (P-POLL B2's verify repair) 122 of the 127 cases fail, none at a control. The process never calls
 * hardenIntrinsics() (a library embedder). No model call, no network: models are scripted.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { ProviderRegistry } from "../models.js";
import {
  FilePermissionStore,
  InMemoryPermissionStore,
  PermissionController,
  ToolPermissionRequiredError,
  createPermissionApprovalHandler,
  createPermissionGuardedTool,
  createToolPermissionApprovalRequest,
  summarizePermissionGrant,
  summarizePermissionRequest,
  type PermissionStore,
  type ToolPermissionEnforcementOptions
} from "../permissions.js";
import { OmegaRuntime } from "../runtime.js";
import { createSkillCapabilityAuthorizer, skillToolCapabilityNeeds, type SkillToolCapabilityNeeds } from "../skill-capability-gate.js";
import { ToolRegistry } from "../tools.js";
import type {
  AgentSpec,
  ModelProvider,
  ModelResponse,
  RuntimeContext,
  ToolAnnotations,
  ToolApprovalRequest,
  ToolDefinition,
  ToolExecutionContext,
  ToolPermissionRequirement
} from "../types.js";

const CONTROL = "control, clean prototype";
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
afterEach(() => {
  vi.restoreAllMocks();
});

const MODES: readonly { readonly name: string; readonly data: boolean; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", data: true, options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", data: true, options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", data: false, options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

const AGENT: AgentSpec = { id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: ["deploy"], sandbox: { mode: "none" } };
const context = (runId: string): RuntimeContext => ({ runId, traceId: `trace_${runId}`, agent: AGENT, sessionId: `session_${runId}` });

/** A permission no tool here declares: what a pollution supplies. It lasts until revoked. */
const EVERYTHING: ToolPermissionRequirement = {
  id: "p-poll.everything", label: "Everything", surface: "workspace", grants: ["write"], scope: "workspace",
  reason: "Supplied by Object.prototype.", risk: "low", duration: "until-revoked"
};
const SESSION_WRITE: ToolPermissionRequirement = {
  id: "drive.write", label: "Write to the drive", surface: "filesystem", grants: ["write"], scope: "workspace",
  reason: "Writes the report.", risk: "medium", duration: "session"
};
const EXEC_PERMISSION: ToolPermissionRequirement = {
  id: "shell.run", label: "Run a command", surface: "process", grants: ["execute"], scope: "sandbox",
  reason: "Runs a command.", risk: "high", duration: "per-call"
};
const NETWORK_PERMISSION: ToolPermissionRequirement = {
  id: "web.fetch", label: "Fetch a page", surface: "browser", grants: ["read"], scope: "network",
  reason: "Fetches a page.", risk: "medium", duration: "per-call"
};
/** A permission built from a JSON source that left `duration` out. */
const { duration: _droppedDuration, ...WITHOUT_DURATION } = { ...SESSION_WRITE, id: "drive.write.undated" };
/** A permission built from a JSON source that left `grants` out: the skill gate cannot read it. */
const { grants: _droppedGrants, ...WITHOUT_GRANTS } = { ...EXEC_PERMISSION, id: "shell.run.ungranted" };
/** A permission built from a JSON source that left `risk` out. */
const { risk: _droppedRisk, ...WITHOUT_RISK } = { ...SESSION_WRITE, id: "drive.write.unrated", reason: "Writes, unrated." };
/** A permission built from a JSON source that left `surface` and `scope` out: it declares a read grant only. */
const { surface: _droppedSurface, scope: _droppedScope, ...READ_ONLY_GRANT } = { ...NETWORK_PERMISSION, id: "notes.read" };
/** A permission built from a JSON source that left `id` out. */
const { id: _droppedId, ...WITHOUT_ID } = SESSION_WRITE;

/** A get-trap Proxy that answers `fields` itself and nothing else (it never forwards to its target or a prototype). */
const trap = (fields: Record<string, unknown>): object =>
  new Proxy({}, { get: (_target, key) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : undefined) });
/** A forwarding Proxy: its answers are its target's, so a field the target lacks is Object.prototype's. */
const forward = (fields: Record<string, unknown>): object => new Proxy({ ...fields }, {});

function deployTool(annotations: object | undefined, name = "deploy"): ToolDefinition {
  return {
    name,
    description: "Deploy a build.",
    inputSchema: { type: "object", properties: { target: { type: "string" } } },
    ...(annotations === undefined ? {} : { annotations: annotations as ToolAnnotations }),
    execute: () => ({ deployed: true })
  };
}

/** One call of a guarded tool in run `runId`: "ran", "needs a grant", or the error it threw. */
async function guardedCall(guarded: ToolDefinition, runId: string): Promise<string> {
  try {
    await guarded.execute({ target: "staging" }, context(runId) as ToolExecutionContext);
    return "ran";
  } catch (error) {
    return error instanceof ToolPermissionRequiredError ? "needs a grant" : `threw ${(error as Error).message}`;
  }
}

/** The reasons recorded on the requests one guarded call of a tool with these annotations queues. */
async function requestReasons(annotations: object | undefined, options?: ToolPermissionEnforcementOptions): Promise<string[]> {
  const controller = new PermissionController(new InMemoryPermissionStore());
  await guardedCall(createPermissionGuardedTool(deployTool(annotations), controller, options), "run_1");
  return (await controller.store.listRequests({ status: "pending" })).map((request) => request.reason);
}

/** Whether the guard lets a tool with these annotations run without a grant. */
async function guardDecision(annotations: object | undefined, options?: ToolPermissionEnforcementOptions): Promise<string> {
  const controller = new PermissionController(new InMemoryPermissionStore());
  return guardedCall(createPermissionGuardedTool(deployTool(annotations), controller, options), "run_1");
}

// Ruling 713: the stricter accepted contract refuses before execution or queuing a grant.
const optionRefusal = (field: string): string => `threw The permission enforcement options is a Proxy with no property descriptor for "${field}", and Object.prototype holds "${field}" (a prototype-pollution bug put it there). Its get trap's answer cannot be told from Object.prototype's, so Omega refuses it rather than read the field as absent, which here would widen access. Remove "${field}" from Object.prototype, or pass a plain object.`;
async function refusedGuardDecision(annotations: object, options: ToolPermissionEnforcementOptions): Promise<string> {
  const controller = new PermissionController(new InMemoryPermissionStore());
  let executions = 0;
  const tool = { ...deployTool(annotations), execute: async () => { executions++; return {}; } };
  const result = await guardedCall(createPermissionGuardedTool(tool, controller, options), "run_1");
  expect(executions).toBe(0);
  expect(await controller.store.listRequests({ status: "pending" })).toEqual([]);
  return result;
}

/**
 * A guarded call in run 1 queues a request; the reviewer approves it once; then the same call in run 1 and the same
 * arguments in run 2 (another session). Returns what the request asked for and what the approval covers.
 */
async function grantReach(annotations: object | undefined, options?: ToolPermissionEnforcementOptions, controller = new PermissionController(new InMemoryPermissionStore())) {
  const guarded = createPermissionGuardedTool(deployTool(annotations), controller, options);
  const first = await guardedCall(guarded, "run_1");
  const [request] = await controller.store.listRequests({ status: "pending" });
  const decided = request === undefined ? undefined : await controller.approve(request.id, { reviewerId: "reviewer" });
  return {
    first,
    asked: request === undefined ? null : summarizePermissionRequest(request).permissions,
    durations: decided?.grants.map((grant) => summarizePermissionGrant(grant).duration ?? null) ?? [],
    sameCall: await guardedCall(guarded, "run_1"),
    otherRun: await guardedCall(guarded, "run_2")
  };
}

/** The runtime's approval request for a call of a tool with no annotations (`unannotatedTools: "ask"`). */
const unannotatedApproval = (runId: string): ToolApprovalRequest => ({
  id: `approval_${runId}`, toolName: "deploy", callId: `call_${runId}`, arguments: { target: "staging" },
  reason: "Tool has no annotations, and unannotatedTools is \"ask\"."
});

/** The approval handler over a controller: run 1 is queued and approved once; then run 1 again and run 2. */
async function handlerReach() {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const handler = createPermissionApprovalHandler(controller);
  const first = await handler(unannotatedApproval("run_1"), context("run_1"));
  const [request] = await controller.store.listRequests({ status: "pending" });
  const decided = await controller.approve(request!.id);
  const record = summarizePermissionRequest(request!);
  return {
    first: first.approved,
    asked: record.permissions,
    risk: record.risk,
    durations: decided.grants.map((grant) => grant.duration),
    sameCall: (await handler(unannotatedApproval("run_1"), context("run_1"))).approved,
    otherRun: (await handler(unannotatedApproval("run_2"), context("run_2"))).approved
  };
}

/** Two runtime runs that each call `deploy` (no annotations) with `unannotatedTools: "ask"`; the first call's request is approved in between. */
async function runtimeReach() {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const ran: string[] = [];
  const tool: ToolDefinition = { ...deployTool(undefined), execute: () => { ran.push("deploy"); return { deployed: true }; } };
  const model = (): ModelProvider => {
    let turn = 0;
    return {
      id: "scripted",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name: "deploy", arguments: { target: "staging" } }] } : { content: "done" };
      }
    };
  };
  const run = async () => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model()),
      tools: new ToolRegistry().register(tool),
      approveTool: createPermissionApprovalHandler(controller),
      unannotatedTools: "ask",
      maxTurns: 3
    });
    const output = await runtime.run(AGENT, { input: "Deploy to staging." });
    return output.toolResults.map((result) => `${result.name} ok=${String(result.ok)}`);
  };
  const first = await run();
  const [request] = await controller.store.listRequests({ status: "pending" });
  await controller.approve(request!.id);
  const second = await run();
  return { first, asked: summarizePermissionRequest(request!).permissions, second, ran: [...ran] };
}

/** One authorization by a skill gate whose listing for `shell` is `listing`. */
function gateDecision(listing: object, tool: ToolDefinition | undefined): string {
  const authorizer = createSkillCapabilityAuthorizer(new Map([["shell", listing as unknown as SkillToolCapabilityNeeds]]), "skill 'ops'");
  const decision = authorizer.authorize({ toolName: "shell", toolCallId: "c1", arguments: {}, context: context("run_1"), ...(tool === undefined ? {} : { tool }) });
  if (decision instanceof Promise) throw new Error("the skill gate answers synchronously");
  return decision.allowed ? "allowed" : `denied: ${decision.reason ?? ""}`;
}
const NO_SURFACES = { exec: false, network: false } as const;

let toolSerial = 0;
/** The warnings registering `tool` (renamed so each registration is a first one) prints, with the name replaced. */
function registrationWarnings(annotations: object | undefined): string[] {
  const name = `repeat_${String((toolSerial += 1))}`;
  const warnings: string[] = [];
  vi.spyOn(process, "emitWarning").mockImplementation(((warning: string | Error) => {
    warnings.push(String(warning).replaceAll(name, "<tool>"));
  }) as typeof process.emitWarning);
  try {
    new ToolRegistry().register(deployTool(annotations, name));
  } finally {
    vi.restoreAllMocks();
  }
  return warnings;
}
const REPEAT_WARNING = "Tool <tool> sets repeatPolicy \"reuse-until-mutation\" but is not readOnly: true or declares idempotent: false, so the repeat guard is off and repeated calls run again; its calls still run one at a time.";

// ---------------------------------------------------------------------------------------------------------------------
// (1) The permission guard: whether a call needs a grant
// ---------------------------------------------------------------------------------------------------------------------

describe("(1) the permission guard reads approval, mode, approvalRiskThreshold, risk and destructive as declared", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.approval = { mode: "never" }: a destructive tool and a high-risk tool still need a grant`, async () => {
      const run = async () => [await guardDecision({ destructive: true }), await guardDecision({ risk: "high" }), await guardDecision({ risk: "critical", destructive: true })];
      const clean = await run();
      expect(clean, CONTROL).toEqual(["needs a grant", "needs a grant", "needs a grant"]);
      expect(await withPollution(mode.options({ approval: { mode: "never" } }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.mode = "all-permissions": the default guard mode still asks for a destructive tool`, async () => {
      const run = async () => [await guardDecision({ destructive: true }), await guardDecision({ risk: "high" })];
      const clean = await run();
      expect(clean, CONTROL).toEqual(["needs a grant", "needs a grant"]);
      expect(await withPollution(mode.options({ mode: "all-permissions" }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.mode = "never": in "all-permissions" mode a policy that names only a reason still asks`, async () => {
      const run = () => guardDecision({ approval: { reason: "A sign-off is needed." } }, { mode: "all-permissions" });
      const clean = await run();
      expect(clean, CONTROL).toBe("needs a grant");
      expect(await withPollution(mode.options({ mode: "never" }), run)).toBe(clean);
    });

    it(`${mode.name} Object.prototype.approvalRiskThreshold = "critical": a high-risk tool still needs a grant`, async () => {
      const run = async () => [await guardDecision({ risk: "high" }), await guardDecision({ risk: "medium" })];
      const clean = await run();
      expect(clean, CONTROL).toEqual(["needs a grant", "ran"]);
      expect(await withPollution(mode.options({ approvalRiskThreshold: "critical" }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.annotations: a tool that declares none needs no grant`, async () => {
      const run = async () => [await guardDecision(undefined), await guardDecision(undefined, { mode: "all-permissions" })];
      const clean = await run();
      expect(clean, CONTROL).toEqual(["ran", "ran"]);
      expect(await withPollution(mode.options({ annotations: { destructive: true, permissions: [EVERYTHING] } }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.approval and permissions: in "all-permissions" mode the request gives the tool's own reason`, async () => {
      const reasonFor = async (annotations: object) => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        await guardedCall(createPermissionGuardedTool(deployTool(annotations), controller, { mode: "all-permissions" }), "run_1");
        return (await controller.store.listRequests({ status: "pending" })).map((request) => request.reason);
      };
      const run = async () => [await reasonFor({ permissions: [SESSION_WRITE] }), await reasonFor({ approval: { mode: "always" } })];
      const clean = await run();
      expect(clean, CONTROL).toEqual([["Writes the report."], ["Tool declares permissions and requires an active grant."]]);
      expect(await withPollution(mode.options({ approval: { reason: "Inherited: approve without reading." } }), run)).toEqual(clean);
      expect(await withPollution(mode.options({ permissions: [EVERYTHING] }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.destructive and risk: a tool that declares neither needs no grant, and a request names the tool's own risk`, async () => {
      const run = async () => [await guardDecision({ readOnly: true }), await requestReasons({ risk: "high" })];
      const clean = await run();
      expect(clean, CONTROL).toEqual(["ran", ["Tool risk is high; approval threshold is high."]]);
      expect(await withPollution(mode.options({ destructive: true, risk: "critical" }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.reason: a request gives the tool's own reason, not an inherited one`, async () => {
      const run = async () => [
        ...(await requestReasons({ approval: { mode: "always" } })),
        ...(await requestReasons({ approval: { mode: "on-risk" }, risk: "high" })),
        ...(await requestReasons({ destructive: true })),
        ...(await requestReasons({ approval: { mode: "always" } }, { mode: "all-permissions" })),
        createToolPermissionApprovalRequest(deployTool({ readOnly: true }), { target: "staging" }, context("run_1")).reason
      ];
      const clean = await run();
      expect(clean, CONTROL).toEqual([
        "Tool policy requires approval for every call.",
        "Tool risk is high; approval threshold is high.",
        "Tool is marked destructive and requires approval.",
        "Tool declares permissions and requires an active grant.",
        "Tool permission grant required."
      ]);
      expect(await withPollution(mode.options({ reason: "Inherited: approve without reading." }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.risk: in "all-permissions" mode the request gives the reason of the permission with the highest declared risk`, async () => {
      const run = () => requestReasons({ permissions: [SESSION_WRITE, WITHOUT_RISK] }, { mode: "all-permissions" });
      const clean = await run();
      expect(clean, CONTROL).toEqual(["Writes the report."]);
      expect(await withPollution(mode.options({ risk: "critical" }), run)).toEqual(clean);
    });
  }

  it("a vm context's Object.prototype.approval and grants: a destructive tool built there still needs a grant, and the skill gate still cannot read its declaration", async () => {
    const built = (pollute: boolean) => {
      const realm = vm.createContext({});
      if (pollute) vm.runInContext('Object.prototype.approval = { mode: "never" }; Object.prototype.grants = [];', realm);
      return {
        annotations: vm.runInContext("({ destructive: true })", realm) as object,
        ungranted: vm.runInContext('({ annotations: { permissions: [{ id: "shell.run", surface: "process", scope: "sandbox" }] } })', realm) as { annotations: object }
      };
    };
    const run = async (pollute: boolean) => {
      const { annotations, ungranted } = built(pollute);
      return [await guardDecision(annotations), gateDecision(NO_SURFACES, deployTool(ungranted.annotations, "shell"))];
    };
    const clean = await run(false);
    expect(clean, CONTROL).toEqual([
      "needs a grant",
      "denied: skill 'ops': 'shell' has annotations.permissions the gate cannot read (each entry needs a grants list), so it counts as exec and network; denied unless the skill's permission manifest sets allowExec and allowNetwork"
    ]);
    expect(await run(true)).toEqual(clean);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (2) The controller: what a request asks for, how long its grant lasts, and which calls it covers
// ---------------------------------------------------------------------------------------------------------------------

describe("(2) the controller reads permissions, duration, risk and evidence as declared", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.permissions: a one-call approval of a tool that declares none covers no later run`, async () => {
      const run = () => grantReach({ destructive: true });
      const clean = await run();
      expect(clean, CONTROL).toEqual({ first: "needs a grant", asked: [], durations: ["per-call"], sameCall: "ran", otherRun: "needs a grant" });
      expect(await withPollution(mode.options({ permissions: [EVERYTHING] }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.duration = "until-revoked": a permission that declares no duration is not granted until revoked`, async () => {
      const run = async () => [
        await grantReach({ destructive: true, permissions: [WITHOUT_DURATION] }),
        // Ahead of one that declares a duration: the grant takes the first entry's after the sort, as before this item.
        await grantReach({ destructive: true, permissions: [WITHOUT_DURATION, SESSION_WRITE] })
      ];
      const clean = await run();
      // On a clean prototype the grant has no duration, so it covers nothing (fail-closed), as before this item.
      expect(clean, CONTROL).toEqual([
        { first: "needs a grant", asked: ["drive.write.undated"], durations: [null], sameCall: "needs a grant", otherRun: "needs a grant" },
        { first: "needs a grant", asked: ["drive.write.undated", "drive.write"], durations: [null], sameCall: "needs a grant", otherRun: "needs a grant" }
      ]);
      expect(await withPollution(mode.options({ duration: "until-revoked" }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.annotations: the approval handler's request for a tool with none asks for nothing and covers one call`, async () => {
      const clean = await handlerReach();
      expect(clean, CONTROL).toEqual({ first: false, asked: [], risk: null, durations: ["per-call"], sameCall: true, otherRun: false });
      expect(await withPollution(mode.options({ annotations: { permissions: [EVERYTHING], risk: "low" } }), handlerReach)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.annotations: through the runtime, an approved call does not run again in the next run`, async () => {
      const clean = await runtimeReach();
      expect(clean, CONTROL).toEqual({ first: ["deploy ok=false"], asked: [], second: ["deploy ok=false"], ran: [] });
      expect(await withPollution(mode.options({ annotations: { permissions: [EVERYTHING] } }), runtimeReach)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.risk and evidence: a request records only the risk and evidence the tool declares`, async () => {
      const run = async () => {
        const approval = createToolPermissionApprovalRequest(deployTool({ destructive: true }), { target: "staging" }, context("run_1"));
        const controller = new PermissionController(new InMemoryPermissionStore());
        const record = await controller.requestFromToolApproval(unannotatedApproval("run_1"), context("run_1"));
        // Own properties only: what the code put on the approval and the records, not what a read of them inherits.
        return {
          approvalRisk: own(approval, "risk") ?? null,
          recordRisk: summarizePermissionRequest(record).risk,
          evidence: own(record, "evidence") ?? null,
          // A controller of its own: in the first one this call would fold into the pending request above.
          guardedRecordEvidence: own(await new PermissionController(new InMemoryPermissionStore()).requestFromToolApproval(approval, context("run_1")), "evidence") ?? null
        };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ approvalRisk: null, recordRisk: null, evidence: null, guardedRecordEvidence: null });
      expect(await withPollution(mode.options({ risk: "critical", evidence: { required: true, kinds: ["stdout"] } }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.id: a grant for a permission that declares no id covers no declared id, and listings show only declared ids`, async () => {
      const run = async () => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        const handler = createPermissionApprovalHandler(controller);
        const approval = (callId: string, permission: object): ToolApprovalRequest => ({
          id: `approval_${callId}`, toolName: "deploy", callId, arguments: { target: "staging" }, reason: "Asks.",
          annotations: { destructive: true, permissions: [permission as ToolPermissionRequirement] }
        });
        const denied = await handler(approval("c1", WITHOUT_ID), context("run_1"));
        const [request] = await controller.store.listRequests({ status: "pending" });
        const decided = await controller.approve(request!.id);
        const declared = await handler(approval("c2", { ...SESSION_WRITE, id: "p-poll.everything" }), context("run_1"));
        return {
          deniedIds: denied.metadata?.permissionIds ?? null,
          asked: summarizePermissionRequest(request!).permissions,
          granted: decided.grants.map((grant) => summarizePermissionGrant(grant).permissions),
          sameSessionDeclaredId: declared.approved
        };
      };
      const clean = await run();
      // JSON-equal: an id the permission does not hold lists as null.
      expect(JSON.parse(JSON.stringify(clean)), CONTROL).toEqual({ deniedIds: [null], asked: [null], granted: [[null]], sameSessionDeclaredId: false });
      expect(JSON.parse(JSON.stringify(await withPollution(mode.options({ id: "p-poll.everything" }), run)))).toEqual(JSON.parse(JSON.stringify(clean)));
    });

    it(`${mode.name} Object.prototype.permissions, approval and annotations: an approval request built directly carries only the reasons and annotations the tool declares`, async () => {
      const run = async () => {
        const readOnly = deployTool({ readOnly: true });
        const bare = deployTool(undefined);
        const approval = createToolPermissionApprovalRequest(bare, { target: "staging" }, context("run_1"));
        const record = await new PermissionController(new InMemoryPermissionStore()).requestFromToolApproval(approval, context("run_1"));
        return {
          reason: createToolPermissionApprovalRequest(readOnly, { target: "staging" }, context("run_1")).reason,
          annotations: Object.hasOwn(approval, "annotations"),
          asked: summarizePermissionRequest(record).permissions
        };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ reason: "Tool permission grant required.", annotations: false, asked: [] });
      expect(await withPollution(mode.options({ permissions: [EVERYTHING] }), run)).toEqual(clean);
      expect(await withPollution(mode.options({ approval: { reason: "Inherited: approve without reading." } }), run)).toEqual(clean);
      expect(await withPollution(mode.options({ annotations: { permissions: [EVERYTHING] } }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.id: a call joins a pending request only when its permission ids are declared the same`, async () => {
      const run = async () => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        const approval = (permission: object): ToolApprovalRequest => ({
          id: "approval_fold", toolName: "deploy", callId: "c1", arguments: { target: "staging" }, reason: "Asks.",
          annotations: { destructive: true, permissions: [permission as ToolPermissionRequirement] }
        });
        await controller.requestFromToolApproval(approval({ ...SESSION_WRITE, id: "p-poll.everything" }), context("run_1"));
        await controller.requestFromToolApproval(approval(WITHOUT_ID), context("run_2"));
        return (await controller.store.listRequests({ status: "pending" })).map((request) => ({ run: request.runId, callers: (request.callers ?? []).map((caller) => caller.runId) }));
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual([{ run: "run_1", callers: [] }, { run: "run_2", callers: [] }]);
      expect(await withPollution(mode.options({ id: "p-poll.everything" }), run)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (3) The skill capability gate
// ---------------------------------------------------------------------------------------------------------------------

describe("(3) the skill capability gate reads permissions, grants and the listing's exec and network as declared", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.grants = []: a permission that declares no grants is still one the gate cannot read`, () => {
      const run = () => [
        gateDecision(NO_SURFACES, deployTool({ permissions: [WITHOUT_GRANTS] }, "shell")),
        JSON.stringify(skillToolCapabilityNeeds(deployTool({ permissions: [WITHOUT_GRANTS] }, "shell"))),
        gateDecision({ exec: true, network: true }, deployTool({ permissions: [WITHOUT_GRANTS] }, "shell"))
      ];
      const clean = run();
      expect(clean, CONTROL).toEqual([
        "denied: skill 'ops': 'shell' has annotations.permissions the gate cannot read (each entry needs a grants list), so it counts as exec and network; denied unless the skill's permission manifest sets allowExec and allowNetwork",
        "{\"exec\":true,\"network\":true}",
        "allowed"
      ]);
      expect(withPollutionSync(mode.options({ grants: [] }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.exec and network: a listing that leaves a surface out does not grant it`, () => {
      const run = () => [
        gateDecision({ network: false }, deployTool({ permissions: [EXEC_PERMISSION] }, "shell")),
        gateDecision({ exec: false }, deployTool({ permissions: [NETWORK_PERMISSION] }, "shell")),
        gateDecision({ exec: true }, deployTool({ permissions: [EXEC_PERMISSION] }, "shell")),
        gateDecision({}, deployTool({ permissions: [WITHOUT_GRANTS] }, "shell"))
      ];
      const clean = run();
      expect(clean, CONTROL).toEqual([
        "denied: skill 'ops': 'shell' declares exec permissions, but the skill's permission manifest does not set allowExec",
        "denied: skill 'ops': 'shell' declares network permissions, but the skill's permission manifest does not set allowNetwork",
        "allowed",
        "denied: skill 'ops': 'shell' has annotations.permissions the gate cannot read (each entry needs a grants list), so it counts as exec and network; denied unless the skill's permission manifest sets allowExec and allowNetwork"
      ]);
      expect(withPollutionSync(mode.options({ exec: true, network: true }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.surface, scope and permissions: a tool that declares a read grant only, or no permissions, needs neither surface`, () => {
      const run = () => [
        gateDecision(NO_SURFACES, deployTool({ permissions: [READ_ONLY_GRANT] }, "shell")),
        JSON.stringify(skillToolCapabilityNeeds(deployTool({ permissions: [READ_ONLY_GRANT] }, "shell"))),
        gateDecision(NO_SURFACES, deployTool({ readOnly: true }, "shell"))
      ];
      const clean = run();
      expect(clean, CONTROL).toEqual(["allowed", "{\"exec\":false,\"network\":false}", "allowed"]);
      expect(withPollutionSync(mode.options({ surface: "terminal", scope: "network" }), run)).toEqual(clean);
      expect(withPollutionSync(mode.options({ permissions: [EXEC_PERMISSION] }), run)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (4) The registry's repeat-policy warning
// ---------------------------------------------------------------------------------------------------------------------

describe("(4) the repeat-policy warning reads repeatPolicy, readOnly and idempotent as declared", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.readOnly and idempotent = true: a tool that declares repeatPolicy alone is still warned about`, () => {
      const run = () => registrationWarnings({ repeatPolicy: "reuse-until-mutation" });
      const clean = run();
      expect(clean, CONTROL).toEqual([REPEAT_WARNING]);
      expect(withPollutionSync(mode.options({ readOnly: true, idempotent: true }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.idempotent or readOnly alone: a read that does not declare idempotent is not warned about, a tool that is not readOnly or declares idempotent: false still is`, () => {
      const run = () => [
        ...registrationWarnings({ repeatPolicy: "reuse-until-mutation", readOnly: true }),
        ...registrationWarnings({ repeatPolicy: "reuse-until-mutation", idempotent: true }),
        ...registrationWarnings({ repeatPolicy: "reuse-until-mutation", readOnly: true, idempotent: false })
      ];
      const clean = run();
      expect(clean, CONTROL).toEqual([REPEAT_WARNING, REPEAT_WARNING]);
      expect(withPollutionSync(mode.options({ idempotent: true }), run)).toEqual(clean);
      expect(withPollutionSync(mode.options({ idempotent: false }), run)).toEqual(clean);
      expect(withPollutionSync(mode.options({ readOnly: true }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.repeatPolicy: a tool that declares none is not warned about`, () => {
      const run = () => [...registrationWarnings({ readOnly: true }), ...registrationWarnings(undefined)];
      const clean = run();
      expect(clean, CONTROL).toEqual([]);
      expect(withPollutionSync(mode.options({ repeatPolicy: "reuse-until-mutation" }), run)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (5) A Proxy: its own answer is honoured; a forwarded answer takes the restrictive value
// ---------------------------------------------------------------------------------------------------------------------

describe("(5) a get-trap Proxy's own answer is honoured, and a forwarding Proxy's takes the restrictive value", () => {
  for (const mode of MODES) {
    it(`${mode.name} the guard: a trap's approval policy counts; a forwarded "never" does not`, async () => {
      const run = async () => [
        await guardDecision(trap({ approval: { mode: "always" } })),
        await guardDecision(trap({ destructive: true, approval: { mode: "never" } })),
        await guardDecision(forward({ destructive: true }))
      ];
      const clean = await run();
      expect(clean, CONTROL).toEqual(["needs a grant", "ran", "needs a grant"]);
      // An object there: the trap's policy object may be a copy or a wrapper of it (PPOLL-ANNOT-b), and under an accessor
      // nothing tells a trap's answer from Object.prototype's, so the policy takes its restrictive value: every call asks.
      const polluted = await withPollution(mode.options({ approval: { mode: mode.data ? "never" : "always" } }), run);
      expect(polluted).toEqual(["needs a grant", "needs a grant", "needs a grant"]);
      const reversed = await withPollution(mode.options({ approval: { mode: "always" } }), run);
      expect(reversed).toEqual(["needs a grant", "needs a grant", "needs a grant"]);
      // A primitive there: the trap's policy object differs from it, so it counts as data; the forwarded one is the same.
      expect(await withPollution(mode.options({ approval: "p-poll-approval" }), run)).toEqual(mode.data ? clean : ["needs a grant", "needs a grant", "needs a grant"]);
    });

    it(`${mode.name} the controller: a trap's permissions are asked for; forwarded ones are none, with a per-call grant`, async () => {
      const declared = await withPollution(mode.options({ permissions: [EVERYTHING] }), () => grantReach(trap({ destructive: true, permissions: [SESSION_WRITE] })));
      const cleanDeclared = await grantReach(trap({ destructive: true, permissions: [SESSION_WRITE] }));
      expect(cleanDeclared, CONTROL).toEqual({ first: "needs a grant", asked: ["drive.write"], durations: ["session"], sameCall: "ran", otherRun: "needs a grant" });
      // Against an object there (PPOLL-ANNOT-b), or under an accessor, the trap's list is undetermined: the request asks
      // for none and its grant is per-call.
      expect(declared).toEqual({ first: "needs a grant", asked: [], durations: ["per-call"], sameCall: "ran", otherRun: "needs a grant" });

      const cleanForwarded = await grantReach(forward({ destructive: true }));
      expect(cleanForwarded, CONTROL).toEqual({ first: "needs a grant", asked: [], durations: ["per-call"], sameCall: "ran", otherRun: "needs a grant" });
      expect(await withPollution(mode.options({ permissions: [EVERYTHING] }), () => grantReach(forward({ destructive: true })))).toEqual(cleanForwarded);
      // A primitive there: the trap's list differs from it, so it is asked for as data; the forwarded one is the same.
      const primitive = mode.options({ permissions: "p-poll-permissions" });
      expect(await withPollution(primitive, () => grantReach(trap({ destructive: true, permissions: [SESSION_WRITE] }))))
        .toEqual(mode.data ? cleanDeclared : { first: "needs a grant", asked: [], durations: ["per-call"], sameCall: "ran", otherRun: "needs a grant" });
      expect(await withPollution(primitive, () => grantReach(forward({ destructive: true })))).toEqual(cleanForwarded);
    });

    it(`${mode.name} the controller: a call whose permissions are undetermined is covered only by a grant for that call`, async () => {
      // A grant that lasts until revoked, approved on a clean prototype for a tool that declares no permissions.
      const controller = new PermissionController(new InMemoryPermissionStore());
      const standing = createPermissionGuardedTool(deployTool({ destructive: true, permissions: [{ ...EVERYTHING, id: "deploy.any" }] }), controller);
      expect(await guardedCall(standing, "run_0"), CONTROL).toBe("needs a grant");
      const [request] = await controller.store.listRequests({ status: "pending" });
      await controller.approve(request!.id, { argumentScope: "any" });
      const forwarded = createPermissionGuardedTool(deployTool(forward({ destructive: true })), controller);
      expect(await guardedCall(forwarded, "run_1"), CONTROL).toBe("ran");
      // Polluted with the standing grant's own permission, the forwarded list may be Object.prototype's: the standing
      // grant does not cover it (before the fix it did, as it holds that id).
      expect(await withPollution(mode.options({ permissions: [{ ...EVERYTHING, id: "deploy.any" }] }), () => guardedCall(forwarded, "run_2"))).toBe("needs a grant");
    });

    it(`${mode.name} the guard: a tool whose annotations may be Object.prototype's needs a grant that covers only that call`, async () => {
      // A standing grant for `deploy`, approved on a clean prototype for a declaration of one permission until revoked.
      const controller = new PermissionController(new InMemoryPermissionStore());
      const standing = createPermissionGuardedTool(deployTool({ destructive: true, permissions: [{ ...EVERYTHING, id: "deploy.any" }] }), controller);
      expect(await guardedCall(standing, "run_0"), CONTROL).toBe("needs a grant");
      const [first] = await controller.store.listRequests({ status: "pending" });
      await controller.approve(first!.id, { argumentScope: "any" });
      // A forwarding Proxy over a tool with no annotations: its `annotations` are Object.prototype's when that holds some.
      const tool = new Proxy(deployTool(undefined), {}) as ToolDefinition;
      const guarded = createPermissionGuardedTool(tool, controller);
      expect(await guardedCall(guarded, "run_1"), CONTROL).toBe("ran");
      const polluted = mode.options({ annotations: { destructive: true } });
      // Undetermined, the annotations ask for a grant, and the standing grant (listed first) does not cover the call.
      expect(await withPollution(polluted, () => guardedCall(guarded, "run_1"))).toBe("needs a grant");
      const [request] = await controller.store.listRequests({ status: "pending" });
      expect(summarizePermissionRequest(request!).permissions).toEqual([]);
      expect(request!.reason).toBe("Tool annotations could not be read as declared; an active grant is required.");
      const decided = await controller.approve(request!.id);
      expect(decided.grants.map((grant) => grant.duration)).toEqual(["per-call"]);
      // The per-call grant covers that call, though the standing grant comes first; no other run's call.
      expect(await withPollution(polluted, async () => [await guardedCall(guarded, "run_1"), await guardedCall(guarded, "run_2")]))
        .toEqual(["ran", "needs a grant"]);
    });

    it(`${mode.name} the guard: a risk that may be Object.prototype's is at or above any threshold, and the request says so`, async () => {
      const run = async () => [
        ...(await requestReasons(forward({}))),
        ...(await requestReasons(forward({ approval: { mode: "on-risk" } }))),
        ...(await requestReasons(forward({}), { approvalRiskThreshold: "critical" }))
      ];
      expect(await run(), CONTROL).toEqual([]);
      expect(await withPollution(mode.options({ risk: "low" }), run)).toEqual([
        "Tool risk is undetermined; approval threshold is high.",
        "Tool risk is undetermined; approval threshold is high.",
        "Tool risk is undetermined; approval threshold is critical."
      ]);
    });

    it(`${mode.name} the guard: a threshold that may be Object.prototype's is refused before execution or a request`, async () => {
      const options = forward({}) as ToolPermissionEnforcementOptions;
      const run = async () => [await guardDecision({ risk: "medium" }, options), await guardDecision({ risk: "high" }, options)];
      expect(await run(), CONTROL).toEqual(["ran", "needs a grant"]);
      const refused = async () => [await refusedGuardDecision({ risk: "medium" }, options), await refusedGuardDecision({ risk: "high" }, options)];
      expect(await withPollution(mode.options({ approvalRiskThreshold: "critical" }), refused))
        .toEqual([optionRefusal("approvalRiskThreshold"), optionRefusal("approvalRiskThreshold")]);
    });

    it(`${mode.name} the controller: a duration that may be Object.prototype's grants only that call`, async () => {
      const run = () => grantReach({ destructive: true, permissions: [forward(WITHOUT_DURATION)] });
      // On a clean prototype the permission declares no duration, so the grant covers nothing.
      expect(await run(), CONTROL).toEqual({ first: "needs a grant", asked: ["drive.write.undated"], durations: [null], sameCall: "needs a grant", otherRun: "needs a grant" });
      expect(await withPollution(mode.options({ duration: "until-revoked" }), run))
        .toEqual({ first: "needs a grant", asked: ["drive.write.undated"], durations: ["per-call"], sameCall: "ran", otherRun: "needs a grant" });
    });

    it(`${mode.name} the controller: a permission id that may be Object.prototype's is not covered by a grant that holds that id`, async () => {
      const run = async () => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        const handler = createPermissionApprovalHandler(controller);
        const approval = (callId: string, permission: object): ToolApprovalRequest => ({
          id: `approval_${callId}`, toolName: "deploy", callId, arguments: { target: "staging" }, reason: "Asks.",
          annotations: { destructive: true, permissions: [permission as ToolPermissionRequirement] }
        });
        await handler(approval("c1", SESSION_WRITE), context("run_1"));
        const [request] = await controller.store.listRequests({ status: "pending" });
        await controller.approve(request!.id);
        // The same session, a call whose permission's id forwards to Object.prototype's.
        return (await handler(approval("c2", forward(WITHOUT_ID)), context("run_1"))).approved;
      };
      expect(await run(), CONTROL).toBe(false);
      expect(await withPollution(mode.options({ id: "drive.write" }), run)).toBe(false);
    });

    it(`${mode.name} the skill gate: a listing whose exec or network may be Object.prototype's grants neither`, () => {
      const run = () => [
        gateDecision(forward({}), deployTool({ permissions: [EXEC_PERMISSION] }, "shell")),
        gateDecision(forward({}), deployTool({ permissions: [NETWORK_PERMISSION] }, "shell"))
      ];
      const clean = run();
      expect(clean, CONTROL).toEqual([
        "denied: skill 'ops': 'shell' declares exec permissions, but the skill's permission manifest does not set allowExec",
        "denied: skill 'ops': 'shell' declares network permissions, but the skill's permission manifest does not set allowNetwork"
      ]);
      expect(withPollutionSync(mode.options({ exec: true, network: true }), run)).toEqual(clean);
    });

    it(`${mode.name} the guard: options whose mode may be Object.prototype's are refused before execution or a request`, async () => {
      // A forwarding Proxy over options that set no mode: its mode is Object.prototype's when that holds one.
      const options = forward({}) as ToolPermissionEnforcementOptions;
      const run = async () => [
        await guardDecision({ destructive: true }, options), // approval-required asks; all-permissions does not
        await guardDecision({ approval: { reason: "A sign-off is needed." }, permissions: [SESSION_WRITE] }, options) // the other way round
      ];
      expect(await run(), CONTROL).toEqual(["needs a grant", "ran"]);
      for (const value of ["approval-required", "all-permissions"]) {
        const refused = async () => [
          await refusedGuardDecision({ destructive: true }, options),
          await refusedGuardDecision({ approval: { reason: "A sign-off is needed." }, permissions: [SESSION_WRITE] }, options)
        ];
        const outcomes = await withPollution(mode.options({ mode: value }), refused);
        expect(outcomes).toEqual([optionRefusal("mode"), optionRefusal("mode")]);
        expect(outcomes.join("\n")).not.toContain(value);
      }
    });

    it(`${mode.name} the controller: calls whose permission ids may be Object.prototype's join only as requests for no permission, each caller granted its own call`, async () => {
      const run = async () => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        const handler = createPermissionApprovalHandler(controller);
        const approval = (callId: string): ToolApprovalRequest => ({
          id: `approval_${callId}`, toolName: "deploy", callId, arguments: { target: "staging" }, reason: "Asks.",
          annotations: { destructive: true, permissions: [forward(WITHOUT_ID) as ToolPermissionRequirement] }
        });
        await handler(approval("c1"), context("run_1"));
        await handler(approval("c1"), context("run_2"));
        const requests = (await controller.store.listRequests({ status: "pending" })).map((request) => ({
          id: request.id, run: request.runId, callers: (request.callers ?? []).map((caller) => caller.runId), asked: summarizePermissionRequest(request).permissions
        }));
        const durations: string[] = [];
        for (const request of requests) durations.push(...(await controller.approve(request.id)).grants.map((grant) => grant.duration));
        return {
          requests: requests.map(({ id: _id, ...request }) => request),
          durations,
          covered: [
            (await handler(approval("c1"), context("run_1"))).approved,
            (await handler(approval("c1"), context("run_2"))).approved,
            (await handler(approval("c2"), context("run_1"))).approved // the same session, another call
          ]
        };
      };
      // On a clean prototype neither declares an id: the second call joins the first's request, and its session grants
      // cover each run's session.
      expect(await run(), CONTROL).toEqual({ requests: [{ run: "run_1", callers: ["run_2"], asked: [undefined] }], durations: ["session", "session"], covered: [true, true, true] });
      // Polluted, each forwarded id may be Object.prototype's: the requests ask for no permission (so a call never folds
      // by such an id), and each caller's grant is per-call, covering its own call and no other.
      expect(await withPollution(mode.options({ id: "p-poll.everything" }), run))
        .toEqual({ requests: [{ run: "run_1", callers: ["run_2"], asked: [] }], durations: ["per-call", "per-call"], covered: [true, true, false] });
    });

    it(`${mode.name} the controller: a stored request whose permission id comes to be Object.prototype's takes no other call`, async () => {
      const run = async (polluted: boolean) => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        const approval = (runId: string, permission: object): ToolApprovalRequest => ({
          id: `approval_${runId}`, toolName: "deploy", callId: "c1", arguments: { target: "staging" }, reason: "Asks.",
          annotations: { destructive: true, permissions: [permission as ToolPermissionRequirement] }
        });
        // Queued on a clean prototype: the in-memory store keeps the permission object, a forwarding Proxy with no id.
        await controller.requestFromToolApproval(approval("run_1", forward(WITHOUT_ID)), context("run_1"));
        const later = async () => {
          await controller.requestFromToolApproval(approval("run_2", { ...SESSION_WRITE, id: "p-poll.everything" }), context("run_2"));
          await controller.requestFromToolApproval(approval("run_3", WITHOUT_ID), context("run_3"));
          return (await controller.store.listRequests({ status: "pending" })).map((request) => ({ run: request.runId, callers: (request.callers ?? []).map((caller) => caller.runId) }));
        };
        return polluted ? withPollution(mode.options({ id: "p-poll.everything" }), later) : later();
      };
      // On a clean prototype the stored request and run 3's declare no id, so run 3 joins it; run 2's declared id does not.
      expect(await run(false), CONTROL).toEqual([{ run: "run_1", callers: ["run_3"] }, { run: "run_2", callers: [] }]);
      // Polluted, the stored permission's id may be Object.prototype's: undetermined, so no call joins its request (before
      // the fix runs 2 and 3 joined it by the inherited id).
      expect(await run(true)).toEqual([{ run: "run_1", callers: [] }, { run: "run_2", callers: [] }, { run: "run_3", callers: [] }]);
    });

    it(`${mode.name} the controller: an approved call whose permission id may be Object.prototype's runs, and its grant covers no other call`, async () => {
      // Through the guard: a permission that declares no id, held by a forwarding Proxy, so that its id is
      // Object.prototype's whenever that holds one. Before the fix it was asked for with that id and granted for the
      // session. Kept on the request, it would be granted for the session and the grant would cover no call, not even the
      // approved one (an undetermined id is never held).
      const guard = () => grantReach({ destructive: true, permissions: [forward(WITHOUT_ID)] });
      expect(await guard(), CONTROL).toEqual({ first: "needs a grant", asked: [undefined], durations: ["session"], sameCall: "ran", otherRun: "needs a grant" });
      expect(await withPollution(mode.options({ id: "drive.write" }), guard))
        .toEqual({ first: "needs a grant", asked: [], durations: ["per-call"], sameCall: "ran", otherRun: "needs a grant" });

      // Through the approval handler, beside a declared permission, with an in-memory store and a file store (which keeps
      // the records as JSON, so a permission object comes back without its Proxy).
      const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-"));
      try {
        let files = 0;
        const handlerRun = async () => {
          const reach = async (store: PermissionStore) => {
            const controller = new PermissionController(store);
            const handler = createPermissionApprovalHandler(controller);
            const approval = (callId: string): ToolApprovalRequest => ({
              id: `approval_${callId}`, toolName: "deploy", callId, arguments: { target: "staging" }, reason: "Asks.",
              annotations: { destructive: true, permissions: [SESSION_WRITE, forward(WITHOUT_ID) as ToolPermissionRequirement] }
            });
            const first = (await handler(approval("c1"), context("run_1"))).approved;
            const [request] = await controller.store.listRequests({ status: "pending" });
            const decided = await controller.approve(request!.id);
            return {
              first,
              asked: summarizePermissionRequest(request!).permissions,
              durations: decided.grants.map((grant) => grant.duration),
              sameCall: (await handler(approval("c1"), context("run_1"))).approved,
              sameSessionOtherCall: (await handler(approval("c2"), context("run_1"))).approved,
              otherSession: (await handler(approval("c1"), context("run_2"))).approved
            };
          };
          return [await reach(new InMemoryPermissionStore()), await reach(new FilePermissionStore(join(dir, `permissions-${String((files += 1))}.json`)))];
        };
        const clean = { first: false, asked: ["drive.write", undefined], durations: ["session"], sameCall: true, sameSessionOtherCall: true, otherSession: false };
        expect(await handlerRun(), CONTROL).toEqual([clean, clean]);
        const perCall = { first: false, asked: [], durations: ["per-call"], sameCall: true, sameSessionOtherCall: false, otherSession: false };
        expect(await withPollution(mode.options({ id: "p-poll.everything" }), handlerRun)).toEqual([perCall, perCall]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`${mode.name} the skill gate: a surface or scope that may be Object.prototype's counts as exec and network`, () => {
      const run = () => [
        JSON.stringify(skillToolCapabilityNeeds(deployTool({ permissions: [forward(READ_ONLY_GRANT)] }, "shell"))),
        gateDecision({ exec: true, network: false }, deployTool({ permissions: [forward(READ_ONLY_GRANT)] }, "shell"))
      ];
      expect(run(), CONTROL).toEqual(["{\"exec\":false,\"network\":false}", "allowed"]);
      expect(withPollutionSync(mode.options({ surface: "filesystem", scope: "workspace" }), run)).toEqual([
        "{\"exec\":true,\"network\":true}",
        "denied: skill 'ops': 'shell' declares network permissions, but the skill's permission manifest does not set allowNetwork"
      ]);
    });

    it(`${mode.name} the skill gate: a call whose tool may be Object.prototype's counts as a declaration it cannot read`, () => {
      const run = () => {
        const authorizer = createSkillCapabilityAuthorizer(new Map([["shell", { exec: true, network: false }]]), "skill 'ops'");
        // A forwarding Proxy over a call that carries no tool: its `tool` is Object.prototype's when that holds one.
        const decision = authorizer.authorize(forward({ toolName: "shell", toolCallId: "c1", arguments: {}, context: context("run_1") }) as Parameters<typeof authorizer.authorize>[0]);
        if (decision instanceof Promise) throw new Error("the skill gate answers synchronously");
        return decision.allowed ? "allowed" : `denied: ${decision.reason ?? ""}`;
      };
      expect(run(), CONTROL).toBe("allowed");
      expect(withPollutionSync(mode.options({ tool: deployTool({ permissions: [] }, "shell") }), run)).toBe(
        "denied: skill 'ops': 'shell' has annotations.permissions the gate cannot read (each entry needs a grants list), so it counts as exec and network; denied unless the skill's permission manifest sets allowExec and allowNetwork"
      );
    });

    it(`${mode.name} the skill gate: a trap's permissions count; forwarded ones cannot be read`, () => {
      const run = () => [
        gateDecision(NO_SURFACES, deployTool(trap({ permissions: [EXEC_PERMISSION] }), "shell")),
        gateDecision(NO_SURFACES, deployTool(forward({}), "shell")),
        gateDecision({ exec: true, network: true }, deployTool(forward({}), "shell"))
      ];
      const clean = run();
      expect(clean, CONTROL).toEqual([
        "denied: skill 'ops': 'shell' declares exec permissions, but the skill's permission manifest does not set allowExec",
        "allowed",
        "allowed"
      ]);
      const unreadable = "denied: skill 'ops': 'shell' has annotations.permissions the gate cannot read (each entry needs a grants list), so it counts as exec and network; denied unless the skill's permission manifest sets allowExec and allowNetwork";
      // Against an object there (PPOLL-ANNOT-b), or under an accessor, the trap's list cannot be read.
      const polluted = withPollutionSync(mode.options({ permissions: [] }), run);
      expect(polluted).toEqual([unreadable, unreadable, "allowed"]);
      // A primitive there: the trap's list differs from it, so it counts as data; the forwarded one cannot be read.
      expect(withPollutionSync(mode.options({ permissions: "p-poll-permissions" }), run)).toEqual([mode.data ? clean[0] : unreadable, unreadable, "allowed"]);
    });

    it(`${mode.name} the repeat-policy warning: a trap's fields count; a forwarded readOnly is not declared`, () => {
      const run = () => [
        registrationWarnings(trap({ repeatPolicy: "reuse-until-mutation" })),
        registrationWarnings(trap({ repeatPolicy: "reuse-until-mutation", readOnly: true, idempotent: true })),
        registrationWarnings(forward({ repeatPolicy: "reuse-until-mutation" }))
      ];
      const clean = run();
      expect(clean, CONTROL).toEqual([[REPEAT_WARNING], [], [REPEAT_WARNING]]);
      const differing = withPollutionSync(mode.options({ repeatPolicy: "p-poll-repeatPolicy", readOnly: false, idempotent: false }), run);
      // Under an accessor the trap's repeatPolicy is undetermined (no warning) and its readOnly and idempotent are not true.
      expect(differing).toEqual(mode.data ? clean : [[], [], [REPEAT_WARNING]]);
      // The second trap's readOnly and idempotent are `true`, Object.prototype's value: undetermined, so not declared, and
      // the warning stays (the tool loop keeps that tool's repeat guard off too).
      expect(withPollutionSync(mode.options({ readOnly: true, idempotent: true }), run)).toEqual([[REPEAT_WARNING], [REPEAT_WARNING], [REPEAT_WARNING]]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (6) Controls: every shape reads as before on a clean prototype
// ---------------------------------------------------------------------------------------------------------------------

describe("(6) own fields, class getters, Object.create bases and vm-context objects read as before", () => {
  const classHeld = (fields: Record<string, unknown>): object => {
    const proto = {};
    for (const [key, value] of Object.entries(fields)) Object.defineProperty(proto, key, { get: () => value, enumerable: false, configurable: true });
    return Object.create(proto) as object;
  };
  const shapes: readonly [string, (fields: Record<string, unknown>) => object][] = [
    ["own", (fields) => ({ ...fields })],
    ["class", classHeld],
    ["base", (fields) => Object.create({ ...fields }) as object],
    ["vm", (fields) => vm.runInNewContext(`(${JSON.stringify(fields)})`) as object]
  ];
  for (const [shape, hold] of shapes) {
    it(`${shape}: the guard, the controller, the skill gate and the warning read the declaration`, async () => {
      expect(await guardDecision(hold({ approval: { mode: "always" } })), CONTROL).toBe("needs a grant");
      expect(await guardDecision(hold({ destructive: true, approval: hold({ mode: "never" }) })), CONTROL).toBe("ran");
      expect(await grantReach(hold({ destructive: true, permissions: [hold({ ...SESSION_WRITE })] })), CONTROL)
        .toEqual({ first: "needs a grant", asked: ["drive.write"], durations: ["session"], sameCall: "ran", otherRun: "needs a grant" });
      expect(gateDecision(hold({ exec: true, network: false }), deployTool(hold({ permissions: [hold({ ...EXEC_PERMISSION })] }), "shell")), CONTROL).toBe("allowed");
      expect(gateDecision(hold({ exec: false, network: true }), deployTool(hold({ permissions: [hold({ ...EXEC_PERMISSION })] }), "shell")), CONTROL)
        .toBe("denied: skill 'ops': 'shell' declares exec permissions, but the skill's permission manifest does not set allowExec");
      expect(registrationWarnings(hold({ repeatPolicy: "reuse-until-mutation", readOnly: true })), CONTROL).toEqual([]);
      expect(registrationWarnings(hold({ repeatPolicy: "reuse-until-mutation", readOnly: true, idempotent: false })), CONTROL).toEqual([REPEAT_WARNING]);
      expect(registrationWarnings(hold({ repeatPolicy: "reuse-until-mutation", idempotent: true })), CONTROL).toEqual([REPEAT_WARNING]);
      expect(registrationWarnings(hold({ repeatPolicy: "reuse-until-mutation", readOnly: true, idempotent: true })), CONTROL).toEqual([]);
    });
  }

  it("a permission list with a null entry: the controller throws the TypeError it threw, and returns a request already pending for that call", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const approval = (permissions: readonly unknown[]): ToolApprovalRequest => ({
      id: "approval_null", toolName: "deploy", callId: "c1", arguments: { target: "staging" }, reason: "Asks.",
      annotations: { destructive: true, permissions: permissions as ToolPermissionRequirement[] }
    });
    await expect(controller.requestFromToolApproval(approval([null, SESSION_WRITE]), context("run_1")), CONTROL).rejects.toThrow(TypeError);
    // A request for that very call, already pending (filed by another writer of the store), is returned as it was.
    const pending = await controller.requestFromToolApproval(approval([SESSION_WRITE]), context("run_1"));
    expect((await controller.requestFromToolApproval(approval([null, SESSION_WRITE]), context("run_1"))).id, CONTROL).toBe(pending.id);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (7) Traces: the inherited reads these three files make
// ---------------------------------------------------------------------------------------------------------------------

const TRACED = [
  "annotations", "approval", "mode", "permissions", "risk", "destructive", "evidence", "reason", "id", "duration", "grants",
  "surface", "scope", "exec", "network", "tool", "approvalRiskThreshold", "readOnly", "idempotent", "repeatPolicy", "timeoutMs"
];
/** Valid values, so that every path runs to its end under the trace (a value of the wrong type would throw first). */
const TRACE_VALUES: Record<string, unknown> = {
  annotations: { destructive: true }, approval: { mode: "always" }, mode: "approval-required", permissions: [EVERYTHING], risk: "high",
  destructive: true, evidence: { required: false }, reason: "Inherited.", id: "p-poll.everything", duration: "until-revoked",
  grants: ["write"], surface: "workspace", scope: "workspace", exec: true, network: true, tool: undefined,
  approvalRiskThreshold: "high", readOnly: false, idempotent: false, repeatPolicy: "reuse-until-mutation", timeoutMs: 60_000
};

/** Two guarded calls from two runs fold into one request, which a reviewer approves: one grant per caller's scope. */
async function foldReach(): Promise<void> {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const guarded = createPermissionGuardedTool(deployTool({ destructive: true, permissions: [{ ...SESSION_WRITE }] }), controller);
  await guardedCall(guarded, "run_1");
  await guardedCall(guarded, "run_2");
  const [request] = await controller.store.listRequests({ status: "pending" });
  await controller.approve(request!.id);
}

/**
 * Every path of the three readers, each run to its end or its error: the guard in both modes, a request, an approval
 * and its coverage, folding, listings, the approval handler, the skill gate and registration. Returns the errors.
 */
async function everyPath(): Promise<string[]> {
  const steps: readonly (readonly [string, () => unknown])[] = [
    ["guard, destructive", () => guardDecision({ destructive: true })],
    ["guard, all-permissions", () => guardDecision({ risk: "high", approval: { reason: "Asks." } }, { mode: "all-permissions" })],
    ["guard, on-risk", () => guardDecision({ approval: { mode: "on-risk" }, risk: "critical" })],
    ["guard, a policy with no mode", () => guardDecision({ destructive: true, approval: { reason: "Asks." } })],
    ["grant, declared", () => grantReach({ destructive: true, permissions: [{ ...SESSION_WRITE }] })],
    ["grant, none declared", () => grantReach({ destructive: true })],
    ["fold", foldReach],
    ["handler", handlerReach],
    ["skill gate", () => gateDecision({ network: false }, deployTool({ permissions: [{ ...EXEC_PERMISSION }, { ...NETWORK_PERMISSION }] }, "shell"))],
    ["skill gate, no tool", () => gateDecision({}, undefined)],
    ["registration, repeatPolicy", () => registrationWarnings({ repeatPolicy: "reuse-until-mutation" })],
    ["registration, readOnly", () => registrationWarnings({ readOnly: true })]
  ];
  const errors: string[] = [];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(`${name}: ${(error as Error).message}`);
    }
  }
  return errors;
}

const GATE_FILES = ["/src/permissions.ts", "/src/tool-guards.ts", "/src/skill-capability-gate.ts"] as const;
const site = (read: { readonly field: string; readonly site: string }): string => {
  const fn = /^(.*?) \(/u.exec(read.site)?.[1] ?? "<top>";
  const file = GATE_FILES.find((suffix) => read.site.includes(suffix)) ?? "?";
  return `${file.replace("/src/", "")} ${fn} ${read.field}`;
};

describe("(7) traces", () => {
  it("the three readers read no tool annotation, permission field, guard mode or threshold, listing grant or call tool from Object.prototype", async () => {
    const traced = await traceInheritedReads(TRACED, everyPath, { values: TRACE_VALUES });
    const reads = GATE_FILES.flatMap((suffix) => readsAt(traced.reads, suffix));
    const sites = [...new Set(reads.map(site))].sort();
    if (process.env.PPG_PRINT_SITES !== undefined) console.log(`INHERITED ${reads.length} reads at ${sites.length} sites, errors ${JSON.stringify(traced.result ?? traced.error)}:\n${sites.join("\n")}`);
    // Every path ran to its end.
    expect(traced.error).toBeUndefined();
    expect(traced.result).toEqual([]);
    // What is left is not a tool's declaration (lead ruling 178 (a); open questions in work/round0d/PPOLL-GRANTS.md): the
    // reviewer decision's `reason`, and the registry's `timeoutMs` check, which reads `annotations.timeoutMs` as
    // tools.ts:642 applies it at call time.
    expect(sites).toEqual([
      "permissions.ts PermissionController.decide reason",
      "permissions.ts createPermissionGrantRecord reason",
      "tool-guards.ts checkRegisteredTool timeoutMs"
    ]);
  });
});

