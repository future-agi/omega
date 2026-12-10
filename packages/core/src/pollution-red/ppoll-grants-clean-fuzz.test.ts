/**
 * PPOLL-GRANTS, clean prototype: the changed reads return what they returned before. Seeded (mulberry32) inputs drive
 * the permission guard (whether a call needs a grant, the approval request it builds, the call's outcome), the
 * controller (the request it queues, folding, the grants an approval creates, which later calls they cover, the
 * listings), the approval handler the runtime calls, the skill capability gate and the registry's repeat-policy warning.
 * Every outcome, refusals and their messages included, is hashed into one SHA-256 per family. The digests were printed
 * by this file at 706c56c75 (P-POLL B2's verify repair), before the fix, and are pinned here: a change of behaviour on a
 * clean Object.prototype changes a digest. Minted ids are replaced by placeholders, and the clock is frozen.
 *
 * Each tool's annotations, its approval policy, each permission, the guard's options, the runtime's approval request and
 * a skill listing are held one of six ways: own fields, a class's getters, an `Object.create` base, a `get`-trap Proxy, a
 * forwarding Proxy, or an object built in a `vm` context. The new reads (tool-annotation-reads.ts) honour all six: on a
 * clean prototype each reads as `value[key]`.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryPermissionStore,
  PermissionController,
  ToolPermissionRequiredError,
  createPermissionApprovalHandler,
  createPermissionGuardedTool,
  createToolPermissionApprovalRequest,
  requiresToolPermissionGrant,
  summarizePermissionGrant,
  summarizePermissionRequest,
  type PermissionGrantArgumentScope,
  type ToolPermissionEnforcementOptions
} from "../permissions.js";
import { createSkillCapabilityAuthorizer, skillToolCapabilityNeeds, type SkillToolCapabilityNeeds } from "../skill-capability-gate.js";
import { ToolRegistry } from "../tools.js";
import type { AgentSpec, JsonObject, RuntimeContext, ToolAnnotations, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "../types.js";

// Records carry `requestedAt`, `grantedAt` and `updatedAt` from the clock: one frozen instant keeps the digests off it.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-24T00:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Baseline digests, except guardAndGrants: ruling 713 / accepted RUNTIME-OPTS-b c1c001b759.
 * Same-VM j-20261028t1104-21512f: all 220 B3 input tapes and 87 reviewer-scope draws replay
 * identically, including on B3 itself. Seventeen strictly refusing lines have individual
 * enforcement-hunk fallibility; the combined accepted guard/label revert restores every B3 byte.
 * Unchanged approval-shape construction with an explicit reason is retained, never normalized.
 * Per-line ledger: pollution-core-r4/audit-3/attribution/seeded-line-ledger.jsonl. */
const DIGESTS: Record<string, string> = {
  guardAndGrants: "8540a47ff4a9240ff076e1230f1f8ee4765e307d83fd048b654cbe396b2e5872",
  approvalHandler: "064b15ea75b7996c53fad7dbabdcced781818d3823620c8dd1a20433a0ab8b74",
  skillGate: "04c171c2a5b7aa00f8d08e45fcb8501aeb870fbb626535dfa0d5232f5bcc33ab",
  // Re-pinned for known issue 12: 40 of 160 lines differ. 37 carry the new warning text ("but is not readOnly: true or
  // declares idempotent: false"); 3 are readOnly tools that declare no idempotent and are no longer warned about. Before: c5f3b091.
  repeatWarning: "abd82b2c7a92727135dfafccf0f625f0953ff356381c6b913e7b9d5a88d09273"
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const MINTED = /\b(approval|perm_req|perm_grant)_[A-Za-z0-9-]+/gu;
const normalize = (value: unknown): string => JSON.stringify(value ?? null).replace(MINTED, "$1_<minted>");
function check(family: string, lines: readonly string[]): void {
  const digest = createHash("sha256").update(lines.join("\n")).digest("hex");
  if (process.env.PPG_DUMP !== undefined) writeFileSync(`${process.env.PPG_DUMP}/${family}.jsonl`, `${lines.join("\n")}\n`);
  if (DIGESTS[family] === "RECORD") console.log(`DIGEST ${family} ${digest} (${lines.length} lines)`);
  else expect(digest, `${family} (${lines.length} lines)`).toBe(DIGESTS[family]);
}

/**
 * The B3 scenario's reviewer decisions, captured from its unchanged guardAndGrants
 * transcript (sha256:af7de43e10cba9e6b5fbeabfc36339d0161af55bbd848fe4d7c102d6bbf48c73).
 * Generate the SAME decision plan even when a stricter guard refuses the request.
 * Each draw still chooses a reviewer's argumentScope; product outcomes never select
 * the next scenario's random inputs. Decisions and outcome hashing remain unchanged.
 */
const B3_APPROVAL_DRAWS: readonly number[] = [
  0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1, 0,
  0, 0, 0, 1, 0, 0, 1, 0, 1, 1, 1, 1, 0, 1, 0, 0, 0, 1, 1, 1, 1, 1,
  1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0,
  1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 1,
  0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0,
  0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0, 1, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 1, 1, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 0,
  1, 1, 0, 1, 0, 0, 1, 0, 0, 1, 1, 1, 0, 1, 1, 1, 0, 1, 0, 1, 0, 0,
  0, 1, 0, 1, 0, 1, 0, 1, 0, 0, 0, 0, 1, 1, 0, 1, 1, 0, 1, 0, 0, 1,
];

const HOLDINGS = ["own", "own", "class", "base", "trap", "forward", "vm"] as const;
type Holding = (typeof HOLDINGS)[number];
/** `fields` held one of six ways. A `vm` object is built from JSON in a fresh context. */
function hold(how: Holding, fields: Record<string, unknown>): object {
  switch (how) {
    case "own":
      return { ...fields };
    case "base":
      return Object.create({ ...fields }) as object;
    case "class": {
      const proto = {};
      for (const [key, value] of Object.entries(fields)) Object.defineProperty(proto, key, { get: () => value, enumerable: false, configurable: true });
      return Object.create(proto) as object;
    }
    case "trap":
      return new Proxy({}, { get: (_target, key) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : undefined) });
    case "forward":
      return new Proxy({ ...fields }, {});
    case "vm":
      return vm.runInNewContext(`(${JSON.stringify(fields)})`) as object;
  }
}
const held = (rand: () => number, fields: Record<string, unknown>): object => hold(pick(rand, HOLDINGS), fields);

const RISKS = ["low", "medium", "high", "critical"] as const;
const DURATIONS = ["per-call", "workflow", "session", "until-revoked"] as const;
const SURFACES = ["filesystem", "terminal", "shell-session", "process", "network", "browser", "workspace"] as const;
const GRANTS = ["read", "write", "execute", "network", "delete"] as const;
const SCOPES = ["workspace", "sandbox", "network", "host"] as const;

/** A seeded permission. Now and then a field is left out, as a permission built from JSON can leave it out. */
function permissionFor(rand: () => number): object {
  const fields: Record<string, unknown> = {
    id: pick(rand, ["fs.write", "shell.run", "web.fetch", "db.drop"]),
    label: "A permission",
    surface: pick(rand, SURFACES),
    grants: GRANTS.filter(() => rand() < 0.35),
    scope: pick(rand, SCOPES),
    reason: pick(rand, ["Writes files.", "Runs a command.", "Fetches a page."]),
    risk: pick(rand, RISKS),
    duration: pick(rand, DURATIONS)
  };
  for (const key of ["id", "grants", "surface", "scope", "risk", "duration", "reason"]) if (rand() < 0.06) delete fields[key];
  return held(rand, fields);
}

/** Seeded annotations: a random subset of the fields the three readers read, each nested object held its own way. */
function annotationsFor(rand: () => number): ToolAnnotations | undefined {
  if (rand() < 0.1) return undefined;
  const fields: Record<string, unknown> = {};
  if (rand() < 0.4) fields.destructive = rand() < 0.6;
  if (rand() < 0.5) fields.risk = pick(rand, RISKS);
  if (rand() < 0.45) {
    const policy: Record<string, unknown> = {};
    if (rand() < 0.85) policy.mode = pick(rand, ["never", "always", "on-risk"]);
    if (rand() < 0.5) policy.reason = pick(rand, ["Needs a sign-off.", "Policy."]);
    fields.approval = held(rand, policy);
  }
  if (rand() < 0.55) fields.permissions = Array.from({ length: Math.floor(rand() * 3) }, () => permissionFor(rand));
  if (rand() < 0.2) fields.evidence = held(rand, { required: rand() < 0.5, kinds: ["stdout"] });
  if (rand() < 0.3) fields.readOnly = rand() < 0.5;
  if (rand() < 0.3) fields.idempotent = rand() < 0.5;
  if (rand() < 0.3) fields.repeatPolicy = "reuse-until-mutation";
  return held(rand, fields) as ToolAnnotations;
}

function optionsFor(rand: () => number): ToolPermissionEnforcementOptions | undefined {
  if (rand() < 0.3) return undefined;
  const fields: Record<string, unknown> = {};
  if (rand() < 0.5) fields.mode = pick(rand, ["approval-required", "all-permissions"]);
  if (rand() < 0.4) fields.approvalRiskThreshold = pick(rand, RISKS);
  if (rand() < 0.2) fields.reason = "The guard's reason.";
  if (rand() < 0.2) fields.pendingReason = "Waiting for a reviewer.";
  return held(rand, fields) as ToolPermissionEnforcementOptions;
}

const AGENT: AgentSpec = { id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: ["deploy"], sandbox: { mode: "none" } };
const contextFor = (runId: string, sessionId: string): RuntimeContext => ({ runId, traceId: `trace_${runId}`, agent: AGENT, sessionId });

function toolWith(annotations: ToolAnnotations | undefined, name = "deploy"): ToolDefinition {
  return {
    name,
    description: "Deploy a build.",
    inputSchema: { type: "object", properties: { target: { type: "string" } } },
    ...(annotations === undefined ? {} : { annotations }),
    execute: () => ({ deployed: true })
  };
}

async function outcome(run: () => unknown): Promise<string> {
  try {
    const value = await run();
    return `ok ${normalize(value)}`;
  } catch (error) {
    if (error instanceof ToolPermissionRequiredError) return `needs a grant: ${normalize(error.message)} ${normalize(summarizePermissionRequest(error.request))}`;
    return `threw ${normalize(error instanceof Error ? error.message : String(error))}`;
  }
}
function settleSync(run: () => unknown): string {
  try {
    return `ok ${normalize(run())}`;
  } catch (error) {
    return `threw ${normalize(error instanceof Error ? error.message : String(error))}`;
  }
}
/** What an approval request holds as its own fields (an approval's `annotations` is the tool's: compared by identity). */
function approvalShape(approval: ToolApprovalRequest, tool: ToolDefinition): unknown {
  return {
    toolName: approval.toolName, callId: approval.callId, arguments: approval.arguments, reason: approval.reason,
    risk: Object.hasOwn(approval, "risk") ? approval.risk : "<none>",
    annotations: Object.hasOwn(approval, "annotations") ? (approval.annotations === tool.annotations ? "<the tool's>" : "<other>") : "<none>"
  };
}

describe("PPOLL-GRANTS clean-prototype digests (recorded at 706c56c75)", () => {
  it("guardAndGrants: the guard's decision and approval request, the queued request, folding, approvals, coverage and listings", async () => {
    const rand = mulberry32(0x6a7101);
    const lines: string[] = [];
    for (let index = 0; index < 220; index += 1) {
      const annotations = annotationsFor(rand);
      const tool = toolWith(annotations);
      const options = optionsFor(rand);
      const controller = new PermissionController(new InMemoryPermissionStore());
      const guarded = createPermissionGuardedTool(tool, controller, options);
      const target = pick(rand, ["staging", "production"]);
      const call = (runId: string, sessionId: string, args: JsonObject = { target }) => outcome(() => guarded.execute(args, contextFor(runId, sessionId) as ToolExecutionContext));
      const requires = settleSync(() => requiresToolPermissionGrant(tool, options));
      const approval = settleSync(() => approvalShape(createToolPermissionApprovalRequest(tool, { target }, contextFor("run_1", "session_1"), options), tool));
      const first = await call("run_1", "session_1");
      // A second run's identical call folds into the pending request, or is covered, or needs none.
      const folded = rand() < 0.4 ? await call("run_2", "session_2") : "not made";
      const pending = await controller.store.listRequests({ status: "pending" });
      const approvalPlan = Array.from({ length: B3_APPROVAL_DRAWS[index]! }, () => pick(rand, ["exact", "any", undefined] as const));
      expect(pending.length, `scenario ${index}: a stricter guard cannot create more requests than B3`).toBeLessThanOrEqual(approvalPlan.length);
      const decisions: string[] = [];
      for (const [requestIndex, request] of pending.entries()) {
        const scope = approvalPlan[requestIndex];
        decisions.push(await outcome(async () => {
          const decided = await controller.approve(request.id, { reviewerId: "reviewer", ...(scope === undefined ? {} : { argumentScope: scope as PermissionGrantArgumentScope }) });
          return { request: summarizePermissionRequest(decided.request), grants: decided.grants.map(summarizePermissionGrant) };
        }));
      }
      const later = [
        await call("run_1", "session_1"),
        await call("run_1", "session_1", { target: "elsewhere" }),
        await call("run_3", "session_1"),
        await call("run_4", "session_4")
      ];
      lines.push(normalize({ index, requires, approval, first, folded, decisions, later }));
    }
    check("guardAndGrants", lines);
  });

  it("approvalHandler: the runtime's approval requests, held each way, through createPermissionApprovalHandler", async () => {
    const rand = mulberry32(0x6a7102);
    const lines: string[] = [];
    for (let index = 0; index < 120; index += 1) {
      const controller = new PermissionController(new InMemoryPermissionStore());
      const handler = createPermissionApprovalHandler(controller, rand() < 0.3 ? { pendingReason: "Queued for review." } : {});
      const annotations = annotationsFor(rand);
      const request = (callId: string): ToolApprovalRequest => {
        const fields: Record<string, unknown> = { id: `approval_${callId}`, toolName: "deploy", callId, arguments: { target: "staging" }, reason: "Asks." };
        if (rand() < 0.5) fields.risk = pick(rand, RISKS);
        if (annotations !== undefined) fields.annotations = annotations;
        // The runtime builds the request literal; an embedder may hand one held another way.
        return (rand() < 0.7 ? { ...fields } : held(rand, fields)) as ToolApprovalRequest;
      };
      const results: string[] = [];
      results.push(await outcome(() => handler(request("c1"), contextFor("run_1", "session_1"))));
      results.push(await outcome(() => handler(request("c1"), contextFor("run_2", "session_2"))));
      for (const pending of await controller.store.listRequests({ status: "pending" })) {
        results.push(await outcome(async () => (await controller.approve(pending.id)).grants.map(summarizePermissionGrant)));
      }
      results.push(await outcome(() => handler(request("c1"), contextFor("run_1", "session_1"))));
      results.push(await outcome(() => handler(request("c2"), contextFor("run_1", "session_1"))));
      results.push(await outcome(() => handler(request("c1"), contextFor("run_5", "session_1"))));
      results.push(await outcome(async () => (await controller.store.listRequests()).map(summarizePermissionRequest)));
      lines.push(normalize({ index, results }));
    }
    check("approvalHandler", lines);
  });

  it("skillGate: skillToolCapabilityNeeds and the authorizer over tools, permissions and listings held each way", () => {
    const rand = mulberry32(0x6a7103);
    const lines: string[] = [];
    for (let index = 0; index < 300; index += 1) {
      const annotations = annotationsFor(rand);
      // Now and then a declaration the gate cannot read: permissions that are not a list, or an entry without grants.
      const odd = rand() < 0.12 ? pick(rand, [{ permissions: "all" }, { permissions: [null] }, { permissions: [{ id: "x" }] }, { permissions: [7] }]) : undefined;
      const tool = rand() < 0.08 ? undefined : toolWith((odd ?? annotations) as ToolAnnotations | undefined, "shell");
      const listingFields: Record<string, unknown> = {};
      if (rand() < 0.8) listingFields.exec = rand() < 0.5;
      if (rand() < 0.8) listingFields.network = rand() < 0.5;
      const listed = rand() < 0.9;
      const grants = new Map<string, SkillToolCapabilityNeeds>(listed ? [["shell", held(rand, listingFields) as SkillToolCapabilityNeeds]] : []);
      const authorizer = createSkillCapabilityAuthorizer(grants, "skill 'ops'");
      const input = { toolName: "shell", toolCallId: `c${index}`, arguments: {}, context: contextFor("run_1", "session_1"), ...(tool === undefined ? {} : { tool }) };
      const needs = settleSync(() => skillToolCapabilityNeeds(tool));
      const decision = settleSync(() => authorizer.authorize(rand() < 0.8 ? input : held(rand, input) as typeof input));
      lines.push(normalize({ index, needs, decision }));
    }
    check("skillGate", lines);
  });

  it("repeatWarning: registration warnings over annotations held each way", () => {
    const rand = mulberry32(0x6a7104);
    const lines: string[] = [];
    for (let index = 0; index < 160; index += 1) {
      const name = `fuzz_repeat_${index}`;
      const warnings: string[] = [];
      vi.spyOn(process, "emitWarning").mockImplementation(((warning: string | Error, options?: { code?: string }) => {
        warnings.push(`${options?.code ?? ""} ${String(warning).replaceAll(name, "<tool>")}`);
      }) as typeof process.emitWarning);
      const registered = settleSync(() => {
        new ToolRegistry().register(toolWith(annotationsFor(rand), name));
        return "registered";
      });
      vi.restoreAllMocks();
      lines.push(normalize({ index, registered, warnings }));
    }
    check("repeatWarning", lines);
  });
});
