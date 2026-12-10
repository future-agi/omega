/**
 * PPOLL-GRANTS-b, clean prototype: the changed reads return what they returned before. Seeded (mulberry32) inputs drive
 * a reviewer's decisions (approve, decide and reject, with and without a scope and an edit, valid or not), the grants
 * they create and which later calls those cover (the same arguments, other arguments, the edited arguments, another
 * call, run, session or user), what a covered call runs with through the guard and the approval handler, folding, the
 * listings, a guarded call's `callId`, and the file store over hand-written files that leave fields out. Every outcome,
 * refusals and their messages included, is hashed into one SHA-256 per family. The digests were printed by this file
 * at 1fb813ff6 (PPOLL-GRANTS), before the fix, and are pinned here: a change of behaviour on a clean Object.prototype
 * changes a digest. Minted ids are replaced by placeholders, and the clock is frozen.
 *
 * A decision and a guarded call's input are held one of six ways: own fields, a class's getters, an `Object.create`
 * base, a `get`-trap Proxy, a forwarding Proxy, or an object built in a `vm` context. A run context and a stored grant,
 * whose `userId` B2's `ownField` reads, are held the five ways that read the same on this line and on P-POLL B2's
 * close-out line (no get-trap Proxy: the close-out reads a field a get trap alone answers as absent).
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FilePermissionStore,
  InMemoryPermissionStore,
  PermissionController,
  ToolPermissionRequiredError,
  createPermissionApprovalHandler,
  createPermissionGuardedTool,
  summarizePermissionGrant,
  summarizePermissionRequest,
  type PermissionDecisionInput,
  type PermissionGrantFilter,
  type PermissionGrantRecord,
  type PermissionStore
} from "../permissions.js";
import type { AgentSpec, JsonObject, RuntimeContext, ToolAnnotations, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "../types.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-24T00:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * The digests printed at 1fb813ff6 (before the fix). PPOLL-GRANTS-c re-records decisionsAndCoverage
 * (it was 2b33be0bcb19be2b88724473d64374ed6e7f83ffeb07403d59d671862aba662d at 1fb813ff6 and 39b82721d): a decision whose
 * `approved` only a `get` trap answers (the "trap" holding) is now refused by restrictingField's rule, on a clean
 * prototype too. Lines 48, 64, 76 and 113 of 160 change, each such a decision (refused, so it records nothing and mints
 * no grant, and the later calls and the listing follow); no other line changes (scratch ppoll-grants-b-c/fuzz/).
 * The "keys" argument scope (KI #19) re-records it again, from 5509256c8b27d8ac44f78bfca231c9e6e833d2bdc6f4f4bc4ffdd17a7e0e02ae:
 * the refusal of an unknown `argumentScope` (the "everything" case) now reads `must be "exact", "any" or "keys"`. Restoring
 * the old sentence reproduces the old digest, so no other line changes.
 * The "pattern" argument scope (KI-253) re-records it again, from 33a961155a4473922255d5ad6dd64a757a160bd5755f603dfd353520b9da3fb8:
 * the same refusal now reads `must be "exact", "any", "keys" or "pattern"`. Restoring the previous sentence reproduces
 * 33a96115..., so no other line changes.
 */
const DIGESTS: Record<string, string> = {
  decisionsAndCoverage: "f6f3d49e676641f381e68ba5e1ab5abbac684f355951211e8dd2b43bb9b2266c",
  fileStore: "f7c40a293489d4a818d9b5c20de8d9472e4f6cf6423b4b5cb669ed3c687ecf23"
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
  if (DIGESTS[family] === "RECORD") console.log(`DIGEST ${family} ${digest} (${lines.length} lines)`);
  else expect(digest, `${family} (${lines.length} lines)`).toBe(DIGESTS[family]);
}

const HOLDINGS = ["own", "own", "class", "base", "trap", "forward", "vm"] as const;
const OWN_FIELD_HOLDINGS = ["own", "own", "class", "base", "forward", "vm"] as const;
type Holding = (typeof HOLDINGS)[number];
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

const AGENT: AgentSpec = { id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: ["deploy"], sandbox: { mode: "none" } };
const DURATIONS = ["per-call", "workflow", "session", "until-revoked"] as const;

function contextFor(rand: () => number, runId: string, sessionId: string, userId: string | undefined): RuntimeContext {
  const fields: Record<string, unknown> = { runId, traceId: `trace_${runId}`, agent: AGENT, sessionId };
  if (userId !== undefined) fields.userId = userId;
  // The agent spec is read by its id; the context's own fields are what the reads take.
  return (rand() < 0.6 ? { ...fields } : hold(pick(rand, OWN_FIELD_HOLDINGS), fields)) as RuntimeContext;
}

function annotationsFor(rand: () => number): ToolAnnotations {
  const permissions = Array.from({ length: Math.floor(rand() * 3) }, (_, index) => ({
    id: pick(rand, ["drive.write", "deploy.run", "db.drop"]) + (rand() < 0.2 ? `.${String(index)}` : ""),
    label: "A permission", surface: "filesystem", grants: ["write"], scope: "workspace", reason: "Writes.", risk: "medium",
    duration: pick(rand, DURATIONS)
  }));
  return { destructive: true, ...(permissions.length > 0 || rand() < 0.5 ? { permissions } : {}) } as ToolAnnotations;
}

/** A seeded decision: a scope (valid, invalid or none) and an edit (an object, not one, or none). */
function decisionFields(rand: () => number): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (rand() < 0.5) fields.reviewerId = "reviewer";
  const scope = rand();
  if (scope < 0.35) fields.argumentScope = "exact";
  else if (scope < 0.65) fields.argumentScope = "any";
  else if (scope < 0.7) fields.argumentScope = "everything";
  const edit = rand();
  if (edit < 0.3) fields.arguments = { target: pick(rand, ["canary", "staging", "production"]) };
  else if (edit < 0.34) fields.arguments = "not an object";
  return fields;
}

/** A store that hands each grant out held one of the ways `ownField` reads alike on both lines. */
class HeldGrantStore extends InMemoryPermissionStore {
  constructor(private readonly rand: () => number) {
    super();
  }
  override async listGrants(filter: PermissionGrantFilter = {}): Promise<PermissionGrantRecord[]> {
    return (await super.listGrants(filter)).map((grant) => (this.rand() < 0.6 ? grant : hold(pick(this.rand, OWN_FIELD_HOLDINGS), { ...grant }) as PermissionGrantRecord));
  }
}

async function outcome(run: () => unknown): Promise<string> {
  try {
    return `ok ${normalize(await run())}`;
  } catch (error) {
    if (error instanceof ToolPermissionRequiredError) return `needs a grant: ${normalize(error.message)} ${normalize(summarizePermissionRequest(error.request))}`;
    return `threw ${normalize(error instanceof Error ? error.message : String(error))}`;
  }
}

describe("PPOLL-GRANTS-b clean-prototype digests (recorded at 1fb813ff6)", () => {
  it("decisionsAndCoverage: decisions, the grants they create, what later calls they cover and run with, folding and listings", async () => {
    const rand = mulberry32(0x6a7201);
    const lines: string[] = [];
    const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-b-fuzz-"));
    try {
      for (let index = 0; index < 160; index += 1) {
        const which = rand();
        const store: PermissionStore = which < 0.6 ? new InMemoryPermissionStore() : which < 0.8 ? new HeldGrantStore(rand) : new FilePermissionStore(join(dir, `p-${String(index)}.json`));
        const controller = new PermissionController(store);
        const tool: ToolDefinition = {
          name: "deploy", description: "Deploy a build.", inputSchema: { type: "object", properties: { target: { type: "string" } } },
          annotations: annotationsFor(rand), execute: () => ({ deployed: true })
        };
        const guarded = createPermissionGuardedTool(tool, controller);
        const handler = createPermissionApprovalHandler(controller);
        const userFor = (): string | undefined => (rand() < 0.5 ? undefined : pick(rand, ["alice", "bob"]));
        const firstUser = userFor();
        const target = pick(rand, ["staging", "production"]);
        const inputFor = (args: JsonObject): JsonObject => {
          const fields: Record<string, unknown> = { ...args };
          if (rand() < 0.3) fields.callId = pick(rand, ["c-1", "c-2", "  "]);
          return (rand() < 0.6 ? fields : hold(pick(rand, HOLDINGS), fields)) as JsonObject;
        };
        const guardCall = (runId: string, sessionId: string, userId: string | undefined, args: JsonObject) =>
          outcome(() => guarded.execute(inputFor(args), contextFor(rand, runId, sessionId, userId) as ToolExecutionContext));
        const viaHandler = (callId: string, runId: string, sessionId: string, userId: string | undefined, args: JsonObject) => outcome(async () => {
          const approval: ToolApprovalRequest = { id: `approval_${callId}`, toolName: "deploy", callId, arguments: args, reason: "Asks.", annotations: tool.annotations! };
          const decision = await handler(approval, contextFor(rand, runId, sessionId, userId));
          return { approved: decision.approved, reason: decision.reason, runsWith: Object.hasOwn(decision, "arguments") ? decision.arguments : "<own>" };
        });
        const first = await guardCall("run_1", "session_1", firstUser, { target });
        const folded = rand() < 0.4 ? await guardCall("run_2", "session_2", rand() < 0.5 ? firstUser : userFor(), { target }) : "not made";
        const handled = rand() < 0.4 ? await viaHandler("h1", "run_1", "session_1", firstUser, { target }) : "not made";
        const decisions: string[] = [];
        for (const request of await controller.store.listRequests({ status: "pending" })) {
          const fields = decisionFields(rand);
          const how = rand();
          decisions.push(await outcome(async () => {
            const decided = how < 0.5
              ? await controller.approve(request.id, (rand() < 0.7 ? fields : hold(pick(rand, HOLDINGS), fields)) as Omit<PermissionDecisionInput, "approved">)
              : how < 0.85
                ? await controller.decide(request.id, hold(pick(rand, HOLDINGS), { ...fields, approved: true }) as PermissionDecisionInput)
                : await controller.reject(request.id, fields as Omit<PermissionDecisionInput, "approved">);
            return { request: summarizePermissionRequest(decided.request), edit: decided.request.approvedArguments ?? null, grants: decided.grants.map(summarizePermissionGrant) };
          }));
        }
        const later = [
          await guardCall("run_1", "session_1", firstUser, { target }),
          await guardCall("run_1", "session_1", firstUser, { target: "elsewhere" }),
          await guardCall("run_1", "session_1", firstUser, { target: "canary" }),
          await guardCall("run_3", "session_1", firstUser, { target }),
          await guardCall("run_4", "session_4", userFor(), { target }),
          await viaHandler("h1", "run_1", "session_1", firstUser, { target }),
          await viaHandler("h2", "run_1", "session_1", firstUser, { target: "canary" }),
          await viaHandler("h1", "run_5", "session_5", userFor(), { target })
        ];
        const listed = await outcome(async () => (await controller.store.listGrants()).map(summarizePermissionGrant));
        lines.push(normalize({ index, first, folded, handled, decisions, later, listed }));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    check("decisionsAndCoverage", lines);
  }, 180_000); // file stores take a lock and write a file per change

  it("fileStore: hand-written files that leave lists or record fields out, listed and used by the guard", async () => {
    const rand = mulberry32(0x6a7202);
    const lines: string[] = [];
    const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-b-fuzz-file-"));
    const AT = "2026-10-24T00:00:00.000Z";
    try {
      for (let index = 0; index < 120; index += 1) {
        const grant: Record<string, unknown> = {
          id: `perm_grant_${String(index)}`, requestId: "perm_req_0", status: "active", toolName: "deploy", runId: "run_0", traceId: "trace_run_0",
          agentId: "operator", sessionId: "session_0", callId: "c0", duration: pick(rand, DURATIONS), permissions: [], grantedAt: AT, updatedAt: AT,
          argumentScope: pick(rand, ["exact", "any", "other"]), arguments: { target: "staging" }, approvedArguments: { target: "canary" }, userId: "alice"
        };
        const request: Record<string, unknown> = {
          id: `perm_req_${String(index)}`, status: "pending", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", agentId: "operator",
          sessionId: "session_0", reason: "Asks.", arguments: { target: "staging" }, argumentKeys: ["target"], permissions: [], requestedAt: AT, updatedAt: AT, userId: "alice"
        };
        for (const key of ["duration", "permissions", "argumentScope", "arguments", "approvedArguments", "userId"]) if (rand() < 0.25) delete grant[key];
        for (const key of ["arguments", "permissions", "userId"]) if (rand() < 0.25) delete request[key];
        const state: Record<string, unknown> = {};
        if (rand() < 0.85) state.requests = rand() < 0.8 ? [request] : [];
        if (rand() < 0.85) state.grants = rand() < 0.8 ? [grant] : [];
        const file = join(dir, `p-${String(index)}.json`);
        await writeFile(file, `${JSON.stringify(state)}\n`, "utf8");
        const store = new FilePermissionStore(file);
        const listedRequests = await outcome(async () => (await store.listRequests()).map(summarizePermissionRequest));
        const listedGrants = await outcome(async () => (await store.listGrants()).map(summarizePermissionGrant));
        const guarded = createPermissionGuardedTool({
          name: "deploy", description: "Deploy a build.", inputSchema: { type: "object" }, annotations: { destructive: true }, execute: () => ({ deployed: true })
        }, new PermissionController(store));
        const runUser = rand() < 0.5 ? undefined : pick(rand, ["alice", "bob"]);
        const ctx = { runId: "run_0", traceId: "trace_run_0", agent: AGENT, sessionId: "session_0", ...(runUser === undefined ? {} : { userId: runUser }) };
        const calls = [
          await outcome(() => guarded.execute({ target: "staging" }, ctx as ToolExecutionContext)),
          await outcome(() => guarded.execute({ target: "canary" }, ctx as ToolExecutionContext)),
          await outcome(() => guarded.execute({ target: "production" }, ctx as ToolExecutionContext))
        ];
        lines.push(normalize({ index, listedRequests, listedGrants, calls }));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    check("fileStore", lines);
  }, 180_000);
});
