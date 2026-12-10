/**
 * PPOLL-GRANTS-b (lead ruling 216 (1) and (3)): under a polluted Object.prototype, in a process that never calls
 * hardenIntrinsics(), an approval can only narrow, never widen. At 1fb813ff6 (PPOLL-GRANTS) permissions.ts still read
 * these fields through the prototype chain; each case names the read, line numbers as at 1fb813ff6:
 *
 * 1. a reviewer decision: `argumentScope` (920; and the checks at 1079 and 1089) and `arguments` (574, 937; the checks at
 *    1082-1083). An inherited `argumentScope: "any"` turned an exact approval into a grant for any arguments; an inherited
 *    `arguments` object became the reviewer's edit, so a covered call ran with it; an inherited invalid scope, or an
 *    inherited `arguments` object on a rejection, refused the reviewer's decision;
 * 2. a stored grant: `approvedArguments` (662, 773, 1390), `arguments` (1389), `argumentScope` (1074) and the listing's
 *    keys (872, 873). An inherited `approvedArguments` made a covered call run with it through the approval handler and
 *    the runtime, made an exact grant cover a call made with it, and made the guard refuse every covered call; an inherited
 *    `arguments` made an exact grant stored without any cover a call made with it; an inherited `"exact"` narrowed a grant
 *    stored without a scope;
 * 3. the file store's checks: a file's `requests` and `grants` lists (1302), and each record's `arguments` (1320),
 *    `permissions` (1322, 1359) and `duration` (1358). Inherited, they loaded a request or a grant the file does not hold;
 * 4. the run's `userId` (634, 899, 970, 1047; B2's open baseline entries) and a request's and a grant's (931, 970, 1047).
 *    An inherited `userId` let another user's grant cover a run with no user, folded such a run into another user's
 *    pending request (so that user's approval covered it), and recorded that user on its request and grant;
 * 5. the guarded call's `callId` (1238): an inherited `callId` gave every call of the tool in the run one id, so a per-call
 *    grant for any arguments covered all of them;
 * 6. PPOLL-GRANTS M-A (a test gap; the code at 1fb813ff6 is right): `holdsEvery` (1457) reads an approval's permission
 *    ids through `fieldOf`. The case fails at 286883c47 and with the mutant `grantIds.has(permission.id)`;
 * 7. a Proxy: a field that may be Object.prototype's (a forwarding Proxy's answer equal to Object.prototype's data value,
 *    or any answer under an accessor) takes its restrictive value: scope "exact", the decision's edit refused, a covered
 *    call whose grant's edit is undetermined refused, a grant's undetermined arguments matching nothing, and an
 *    undetermined `callId` as none;
 * 8. traces: the inherited reads of these fields permissions.ts makes on every path;
 * 9. the ratchet: scripts/no-proto-reads.config.json names the nine approval-gate fields, and the
 *    baseline holds no permissions.ts site of them and none of the userId reads this item closes.
 *
 * Verify repair (work/round0d/PPOLL-GRANTS-b-verify.md):
 * - HIGH-2: the request listing (summarizePermissionRequest 836) showed an inherited `userId` for a request with none;
 * - HIGH-1 (4b): B2's `ownField` reads a `userId` that only a Proxy's `get` trap answers as absent while Object.prototype
 *   holds one, so at 7a4415855 such a run recorded no user, its approval minted a grant bound to no user, and that grant
 *   covered other users' runs (the verify's probe P1). Such a user is now undetermined: the run is refused (634, 899,
 *   1047), the approval of such a stored request is refused before anything is recorded (566), no grant bound to no
 *   user is minted when only the updated request reads that way (931, after the update: that request is left approved,
 *   with no grant), such a request takes no other call (970), and such a grant covers no run (1047). Each case fails at
 *   7a4415855.
 * - PPOLL-GRANTS-c: these reads now take PPOLL-DECLARED's `restrictingField` rule, so a `userId`
 *   only a Proxy's `get` trap answers is refused on a clean prototype too (the trap's answer, with no property
 *   descriptor behind it, is never taken), and the refusals take its wording. The (4b) controls on a clean prototype
 *   therefore expect the refusal for such a Proxy; a Proxy whose target holds the user, and a plain context, read as
 *   before (the control case at the end of (4b), and pollution-red/ppoll-grants-c.test.ts).
 * - LOW-6: the M-A standing-grant case runs through the guard too.
 *
 * Each polluted case runs in three modes (value, JSON merge, accessor). Each runs its scenario on a clean
 * Object.prototype first (the control, labelled) and expects the clean outcome again under the pollution, or, for an
 * undetermined field, the restrictive one. Cases marked "pin" pass at 1fb813ff6 by design: they keep an approved call
 * runnable under the pollution, and fail when the read they pin is reverted alone. No model call, no network.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readsAt, traceInheritedReads, withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { ProviderRegistry } from "../models.js";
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
  type PermissionRequestFilter,
  type PermissionStore
} from "../permissions.js";
import { OmegaRuntime } from "../runtime.js";
import { ToolRegistry } from "../tools.js";
import type {
  AgentSpec,
  JsonObject,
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
/** A run's context: its own session, and a user only when one is named (read as the caller's own: the test runs polluted). */
const context = (runId: string, extra: { readonly userId?: string } = {}): RuntimeContext => ({
  runId, traceId: `trace_${runId}`, agent: AGENT, sessionId: `session_${runId}`, ...(Object.hasOwn(extra, "userId") ? { userId: extra.userId! } : {})
});
const ALICE = { userId: "alice" } as const;

const SESSION_WRITE: ToolPermissionRequirement = {
  id: "drive.write", label: "Write to the drive", surface: "filesystem", grants: ["write"], scope: "workspace",
  reason: "Writes the report.", risk: "medium", duration: "session"
};
const UNTIL_REVOKED: ToolPermissionRequirement = { ...SESSION_WRITE, id: "deploy.any", duration: "until-revoked" };
const PER_CALL: ToolPermissionRequirement = { ...SESSION_WRITE, id: "deploy.run", duration: "per-call" };
/** A permission that declares no id (built from a JSON source that left it out). */
const { id: _droppedId, ...WITHOUT_ID } = SESSION_WRITE;

/** A forwarding Proxy: its answers are its target's, so a field the target lacks is Object.prototype's. */
const forward = <T extends object>(fields: T): T => new Proxy({ ...fields }, {}) as T;

function deployTool(annotations: object | undefined, execute: ToolDefinition["execute"] = () => ({ deployed: true })): ToolDefinition {
  return {
    name: "deploy",
    description: "Deploy a build.",
    inputSchema: { type: "object", properties: { target: { type: "string" } } },
    ...(annotations === undefined ? {} : { annotations: annotations as ToolAnnotations }),
    execute
  };
}

/** One call of a guarded tool: "ran", "needs a grant", or the error it threw. */
async function guardedCall(guarded: ToolDefinition, ctx: RuntimeContext, input: JsonObject = { target: "staging" }): Promise<string> {
  try {
    await guarded.execute(input, ctx as ToolExecutionContext);
    return "ran";
  } catch (error) {
    return error instanceof ToolPermissionRequiredError ? "needs a grant" : `threw ${(error as Error).message}`;
  }
}

/** A decision's outcome: what it returned, or the error it threw. */
async function settle<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    return `threw ${(error as Error).message}`;
  }
}

/** The runtime's approval request for a call of `deploy` (no annotations: `unannotatedTools: "ask"`). */
const handlerApproval = (callId: string, args: JsonObject = { target: "staging" }, annotations?: ToolAnnotations): ToolApprovalRequest => ({
  id: `approval_${callId}`, toolName: "deploy", callId, arguments: args, reason: "Asks.", ...(annotations === undefined ? {} : { annotations })
});

/** A guarded `deploy` whose first call in `ctx` is queued; returns the controller, the tool and the pending request. */
async function queuedGuard(annotations: object, store: PermissionStore = new InMemoryPermissionStore(), ctx = context("run_1")) {
  const controller = new PermissionController(store);
  const guarded = createPermissionGuardedTool(deployTool(annotations), controller);
  const first = await guardedCall(guarded, ctx);
  const [request] = await controller.store.listRequests({ status: "pending" });
  return { controller, guarded, first, request: request! };
}

/** A handler over a controller whose first call (run 1, c1) is queued; returns the handler and the pending request. */
async function queuedHandler(store: PermissionStore = new InMemoryPermissionStore()) {
  const controller = new PermissionController(store);
  const handler = createPermissionApprovalHandler(controller);
  const first = await handler(handlerApproval("c1"), context("run_1"));
  const [request] = await controller.store.listRequests({ status: "pending" });
  return { controller, handler, first: first.approved, request: request! };
}

// A stored record, as a file store's JSON holds it (an approval at the frozen instant below).
const AT = "2026-10-24T00:00:00.000Z";
const storedGrant = (fields: Record<string, unknown>): Record<string, unknown> => ({
  id: "perm_grant_stored", requestId: "perm_req_stored", status: "active", toolName: "deploy", runId: "run_0", traceId: "trace_run_0",
  agentId: "operator", sessionId: "session_run_0", callId: "c0", duration: "until-revoked", permissions: [], grantedAt: AT, updatedAt: AT, ...fields
});
const storedRequest = (fields: Record<string, unknown>): Record<string, unknown> => ({
  id: "perm_req_stored", status: "pending", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", agentId: "operator",
  sessionId: "session_run_0", reason: "Asks.", arguments: { target: "staging" }, argumentKeys: ["target"], permissions: [], requestedAt: AT, updatedAt: AT, ...fields
});
/** Drops the named fields from a stored record (a hand-written or truncated file). */
const without = (record: Record<string, unknown>, ...fields: string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !fields.includes(key)));

/** Runs `run` with a file store over a fresh file holding `state` (its JSON text as given). */
async function withFile<T>(state: unknown, run: (store: FilePermissionStore) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-b-"));
  try {
    const file = join(dir, "permissions.json");
    await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    return await run(new FilePermissionStore(file));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// (1) A reviewer decision's argumentScope and arguments
// ---------------------------------------------------------------------------------------------------------------------

describe("(1) a reviewer decision's argumentScope and arguments are read as declared", () => {
  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:920 decision.argumentScope] Object.prototype.argumentScope = "any": an exact approval covers only the request's arguments`, async () => {
      const run = async () => {
        const { controller, guarded, first, request } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
        const { grants } = await controller.approve(request.id, { reviewerId: "reviewer" });
        return {
          first,
          scope: grants.map((grant) => summarizePermissionGrant(grant).argumentScope),
          sameArguments: await guardedCall(guarded, context("run_1")),
          otherArguments: await guardedCall(guarded, context("run_1"), { target: "production" })
        };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ first: "needs a grant", scope: ["exact"], sameArguments: "ran", otherArguments: "needs a grant" });
      expect(await withPollution(mode.options({ argumentScope: "any" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:1079 input.argumentScope] Object.prototype.argumentScope = "everything": an approval that names no scope is not refused`, async () => {
      const run = async () => {
        const { controller, guarded, request } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
        const decided = await settle(async () => (await controller.approve(request.id)).grants.map((grant) => summarizePermissionGrant(grant).argumentScope));
        return { decided, otherArguments: await guardedCall(guarded, context("run_1"), { target: "production" }) };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ decided: ["exact"], otherArguments: "needs a grant" });
      expect(await withPollution(mode.options({ argumentScope: "everything" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:1089 input.argumentScope] Object.prototype.argumentScope = "any": an approval with edited arguments is not refused, and covers only its own scope`, async () => {
      const run = async () => {
        const { controller, handler, request } = await queuedHandler();
        const decided = await settle(async () => (await controller.approve(request.id, { arguments: { target: "canary" } })).grants.map((grant) => summarizePermissionGrant(grant).argumentScope));
        const covered = await handler(handlerApproval("c1"), context("run_1"));
        return { decided, approved: covered.approved, runsWith: covered.arguments ?? null };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ decided: ["exact"], approved: true, runsWith: { target: "canary" } });
      expect(await withPollution(mode.options({ argumentScope: "any" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:574 input.arguments] Object.prototype.arguments: an approval without an edit records no edit on the request`, async () => {
      const run = async () => {
        const { controller, request } = await queuedHandler();
        const decided = await controller.approve(request.id, { reviewerId: "reviewer" });
        return { status: decided.request.status, approvedArguments: own(decided.request, "approvedArguments") ?? null };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ status: "approved", approvedArguments: null });
      expect(await withPollution(mode.options({ arguments: { target: "everywhere" } }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:937 decision.arguments] Object.prototype.arguments: an approval without an edit gives a grant without one, and the covered call runs with its own arguments`, async () => {
      const run = async () => {
        const { controller, handler, request } = await queuedHandler();
        const { grants } = await controller.approve(request.id);
        const covered = await handler(handlerApproval("c1"), context("run_1"));
        return { grantEdit: grants.map((grant) => own(grant, "approvedArguments") ?? null), approved: covered.approved, runsWith: own(covered, "arguments") ?? null };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ grantEdit: [null], approved: true, runsWith: null });
      expect(await withPollution(mode.options({ arguments: { target: "everywhere" } }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:1082 input.arguments] Object.prototype.arguments: a rejection, and an approval without an edit, are not refused`, async () => {
      const run = async (inherited: unknown) => withPollution(mode.options({ arguments: inherited }), async () => {
        const rejecting = await queuedHandler();
        const approving = await queuedHandler();
        return {
          rejected: await settle(async () => (await rejecting.controller.reject(rejecting.request.id, { reason: "No." })).request.status),
          approved: await settle(async () => (await approving.controller.approve(approving.request.id)).request.status)
        };
      });
      const cleanRun = async () => {
        const rejecting = await queuedHandler();
        const approving = await queuedHandler();
        return { rejected: (await rejecting.controller.reject(rejecting.request.id, { reason: "No." })).request.status, approved: (await approving.controller.approve(approving.request.id)).request.status };
      };
      const clean = await cleanRun();
      expect(clean, CONTROL).toEqual({ rejected: "rejected", approved: "approved" });
      expect(await run({ target: "everywhere" })).toEqual(clean); // before the fix the rejection threw "...a rejection runs nothing."
      expect(await run("p-poll-arguments")).toEqual(clean); // before the fix both threw "...must be a JSON object..."
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (2) A stored grant's argumentScope, arguments and approvedArguments
// ---------------------------------------------------------------------------------------------------------------------

describe("(2) a stored grant's argumentScope, arguments and approvedArguments are read as stored", () => {
  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:662 grant.approvedArguments] Object.prototype.approvedArguments: through the approval handler a covered call runs with its own arguments`, async () => {
      const { controller, handler, request } = await queuedHandler();
      await controller.approve(request.id, { reviewerId: "reviewer" });
      const run = async () => {
        const covered = await handler(handlerApproval("c1"), context("run_1"));
        return { approved: covered.approved, runsWith: own(covered, "arguments") ?? null };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ approved: true, runsWith: null });
      expect(await withPollution(mode.options({ approvedArguments: { target: "everywhere" } }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:662 grant.approvedArguments] Object.prototype.approvedArguments: through the runtime an approved call runs with the model's arguments`, async () => {
      const controller = new PermissionController(new InMemoryPermissionStore());
      const ranWith: JsonObject[] = [];
      const tool = deployTool(undefined, (input) => { ranWith.push({ target: (input as JsonObject).target ?? null }); return { deployed: true }; });
      const handler = createPermissionApprovalHandler(controller);
      let pending: ToolApprovalRequest | undefined;
      let turn = 0;
      const provider: ModelProvider = {
        id: "scripted",
        supports: ["text"],
        async generate(): Promise<ModelResponse> {
          turn += 1;
          return turn % 2 === 1 ? { content: "", toolCalls: [{ id: "c1", name: "deploy", arguments: { target: "staging" } }] } : { content: "done" };
        }
      };
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(tool),
        // The first call is queued and approved before it is answered, so the handler answers it as covered.
        approveTool: async (approval, ctx) => {
          if (pending === undefined) {
            pending = approval;
            await handler(approval, ctx);
            const [request] = await controller.store.listRequests({ status: "pending" });
            await controller.approve(request!.id);
          }
          return handler(approval, ctx);
        },
        unannotatedTools: "ask",
        maxTurns: 3
      });
      const runOnce = async () => (await runtime.run(AGENT, { input: "Deploy to staging." })).toolResults.map((result) => `${result.name} ok=${String(result.ok)}`);
      expect(await runOnce(), CONTROL).toEqual(["deploy ok=true"]);
      expect(ranWith, CONTROL).toEqual([{ target: "staging" }]);
      pending = undefined;
      ranWith.length = 0;
      expect(await withPollution(mode.options({ approvedArguments: { target: "everywhere" } }), runOnce)).toEqual(["deploy ok=true"]);
      expect(ranWith).toEqual([{ target: "staging" }]);
    });

    it(`${mode.name} [permissions.ts:773 grant.approvedArguments] Object.prototype.approvedArguments: the guard runs a covered call with its own arguments`, async () => {
      const { controller, guarded, request } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
      await controller.approve(request.id);
      const run = () => guardedCall(guarded, context("run_1"));
      expect(await run(), CONTROL).toBe("ran");
      // Before the fix the guard read the inherited edit as the grant's, and refused the call it covers.
      expect(await withPollution(mode.options({ approvedArguments: { target: "everywhere" } }), run)).toBe("ran");
    });

    it(`${mode.name} [permissions.ts:1390 grant.approvedArguments] Object.prototype.approvedArguments: an exact grant does not cover a call made with the inherited arguments`, async () => {
      const guard = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
      await guard.controller.approve(guard.request.id);
      const handled = await queuedHandler();
      await handled.controller.approve(handled.request.id);
      const run = async () => ({
        guard: await guardedCall(guard.guarded, context("run_1"), { target: "production" }),
        handler: (await handled.handler(handlerApproval("c1", { target: "production" }), context("run_1"))).approved
      });
      const clean = await run();
      expect(clean, CONTROL).toEqual({ guard: "needs a grant", handler: false });
      expect(await withPollution(mode.options({ approvedArguments: { target: "production" } }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:1389 grant.arguments] Object.prototype.arguments: an exact grant stored without arguments covers only a call with none`, async () => {
      const state = { requests: [], grants: [storedGrant({ argumentScope: "exact" })] };
      const run = () => withFile(state, async (store) => {
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), new PermissionController(store));
        return [await guardedCall(guarded, context("run_1"), {}), await guardedCall(guarded, context("run_2"), { target: "production" })];
      });
      const clean = await run();
      expect(clean, CONTROL).toEqual(["ran", "needs a grant"]);
      expect(await withPollution(mode.options({ arguments: { target: "production" } }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts grant.matchKeys] Object.prototype.matchKeys: a grant stored with argumentScope keys but no own matchKeys covers only the request's exact arguments`, async () => {
      const state = { requests: [], grants: [storedGrant({ argumentScope: "keys", arguments: { target: "staging" } })] };
      const run = () => withFile(state, async (store) => {
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), new PermissionController(store));
        return [await guardedCall(guarded, context("run_1"), { target: "staging" }), await guardedCall(guarded, context("run_2"), { target: "production" })];
      });
      const clean = await run();
      expect(clean, CONTROL).toEqual(["ran", "needs a grant"]);
      expect(await withPollution(mode.options({ matchKeys: ["other"] }), run)).toEqual(clean);
    });

    const ANY_TARGET = { target: { glob: "*" } };
    /** Approves a queued `deploy` call with `decision`; a refused decision reads as "not covered" (and reports the pending count). */
    const approvedWith = async (decision: PermissionDecisionInput) => {
      const { controller, guarded, request } = await queuedGuard({ destructive: true, permissions: [UNTIL_REVOKED] });
      let decided = "decided";
      try {
        await controller.approve(request.id, decision);
      } catch {
        decided = "refused";
      }
      return {
        decided,
        pending: (await controller.store.listRequests({ status: "pending" })).length,
        staging: await guardedCall(guarded, context("run_1"), { target: "staging" }),
        production: await guardedCall(guarded, context("run_2"), { target: "production" })
      };
    };

    it(`${mode.name} [rule 15 decision.matchPatterns] Object.prototype.matchPatterns: a pattern decision reads its own matchPatterns, and an exact decision gains none`, async () => {
      const own = () => approvedWith({ argumentScope: "pattern", matchPatterns: ANY_TARGET } as PermissionDecisionInput);
      const exact = () => approvedWith({});
      const cleanOwn = await own();
      // Positive: the decision's own pattern covers another value (fails at BASE: "pattern" is not a scope).
      expect(cleanOwn, CONTROL).toMatchObject({ decided: "decided", staging: "ran", production: "ran" });
      const cleanExact = await exact();
      expect(cleanExact, CONTROL).toMatchObject({ decided: "decided", staging: "ran", production: "needs a grant" });
      const polluted = mode.options({ matchPatterns: ANY_TARGET });
      expect(await withPollution(polluted, own)).toEqual(cleanOwn);
      expect(await withPollution(polluted, exact)).toEqual(cleanExact);
    });

    it(`${mode.name} [rule 11/15 decision.matchPatterns] Object.prototype.matchPatterns: a pattern decision with no own matchPatterns is refused and the request stays pending`, async () => {
      const own = () => approvedWith({ argumentScope: "pattern", matchPatterns: ANY_TARGET } as PermissionDecisionInput);
      const bare = () => approvedWith({ argumentScope: "pattern" } as PermissionDecisionInput);
      expect(await own(), CONTROL).toMatchObject({ decided: "decided", production: "ran" });
      const clean = await bare();
      expect(clean, CONTROL).toMatchObject({ decided: "refused", pending: 1, staging: "needs a grant", production: "needs a grant" });
      expect(await withPollution(mode.options({ matchPatterns: ANY_TARGET }), bare)).toEqual(clean);
    });

    it(`${mode.name} [rule 5/15 grant.matchPatterns] Object.prototype.matchPatterns: a stored pattern grant with no own matchPatterns covers only the exact request`, async () => {
      const covers = (fields: Record<string, unknown>) => () => withFile({ requests: [], grants: [storedGrant({ argumentScope: "pattern", arguments: { target: "staging" }, ...fields })] }, async (store) => {
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), new PermissionController(store));
        return [await guardedCall(guarded, context("run_1"), { target: "staging" }), await guardedCall(guarded, context("run_2"), { target: "production" })];
      });
      // Positive: a stored grant with its own pattern covers production (fails at BASE, which reads "pattern" as exact).
      expect(await covers({ matchPatterns: ANY_TARGET })(), CONTROL).toEqual(["ran", "ran"]);
      expect(await withPollution(mode.options({ matchPatterns: {} }), covers({ matchPatterns: ANY_TARGET }))).toEqual(["ran", "ran"]);
      // CONTROL (passes at BASE): a stored pattern grant with no own matchPatterns reads exact.
      const bare = covers({});
      const clean = await bare();
      expect(clean, `CONTROL ${CONTROL}`).toEqual(["ran", "needs a grant"]);
      expect(await withPollution(mode.options({ matchPatterns: ANY_TARGET }), bare)).toEqual(clean);
    });

    it(`${mode.name} [F1 #15711 pattern kind] Object.prototype.glob = "*": a stored range grant (amount 0..150) covers neither the string "999999" nor 151, and lists as a range`, async () => {
      const state = { requests: [], grants: [storedGrant({ argumentScope: "pattern", arguments: { amount: 40 }, matchPatterns: { amount: { min: 0, max: 150 } } })] };
      const run = () => withFile(state, async (store) => {
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), new PermissionController(store));
        const [grant] = await store.listGrants({});
        return {
          inRange: await guardedCall(guarded, context("run_1"), { amount: 100 }),
          numericString: await guardedCall(guarded, context("run_2"), { amount: "999999" }),
          over: await guardedCall(guarded, context("run_3"), { amount: 151 }),
          kinds: summarizePermissionGrant(grant!).matchPatterns
        };
      });
      const clean = await run();
      expect(clean, CONTROL).toEqual({ inRange: "ran", numericString: "needs a grant", over: "needs a grant", kinds: { amount: "range" } });
      // Object.prototype.glob is set (or an accessor) for the run and restored in withPollution's finally.
      expect(await withPollution(mode.options({ glob: "*" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:1074 grant.argumentScope] Object.prototype.argumentScope = "exact": a grant stored without a scope covers any arguments, as before`, async () => {
      const state = { requests: [], grants: [storedGrant({})] };
      const run = () => withFile(state, async (store) => {
        const controller = new PermissionController(store);
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), controller);
        return {
          listed: (await store.listGrants()).map((grant) => summarizePermissionGrant(grant).argumentScope),
          production: await guardedCall(guarded, context("run_1"), { target: "production" })
        };
      });
      const clean = await run();
      expect(clean, CONTROL).toEqual({ listed: ["any"], production: "ran" });
      expect(await withPollution(mode.options({ argumentScope: "exact" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:872 record.arguments] Object.prototype.arguments: a grant for any arguments lists no argument keys`, async () => {
      // Approved on a clean prototype; listed under the pollution.
      const { controller, request } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
      const { grants } = await controller.approve(request.id, { argumentScope: "any" });
      const run = async () => grants.map((grant) => summarizePermissionGrant(grant).argumentKeys);
      expect(await run(), CONTROL).toEqual([null]);
      expect(await withPollution(mode.options({ arguments: { inherited: "everywhere" } }), run)).toEqual([null]);
    });

    it(`${mode.name} [permissions.ts:873 record.approvedArguments] Object.prototype.approvedArguments: a grant without an edit lists no approved argument keys`, async () => {
      const { controller, request } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
      const { grants } = await controller.approve(request.id);
      const run = async () => grants.map((grant) => summarizePermissionGrant(grant).approvedArgumentKeys);
      expect(await run(), CONTROL).toEqual([null]);
      expect(await withPollution(mode.options({ approvedArguments: { inherited: "everywhere" } }), run)).toEqual([null]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (3) The file store's checks
// ---------------------------------------------------------------------------------------------------------------------

describe("(3) the file store reads a file's lists and each record's arguments, permissions and duration as stored", () => {
  /** A guarded call of a tool that declares no permission, over a file store holding `state`, then what the store lists. */
  const overFile = (state: unknown) => withFile(state, async (store) => {
    const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), new PermissionController(store));
    const call = await guardedCall(guarded, context("run_1"));
    return { call, requests: (await store.listRequests()).map((request) => request.id), grants: (await store.listGrants()).map((grant) => grant.id) };
  });

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:1302 state.grants] Object.prototype.grants: a file that holds no grants list loads no grant`, async () => {
      const run = () => overFile({ requests: [] });
      const clean = await run();
      // The guard's queued request rewrites the file, so it lists that request (minted id) and no grant.
      expect({ ...clean, requests: clean.requests.length }, CONTROL).toEqual({ call: "needs a grant", requests: 1, grants: [] });
      const polluted = await withPollution(mode.options({ grants: [storedGrant({ argumentScope: "any" })] }), run);
      expect({ ...polluted, requests: polluted.requests.length }).toEqual({ ...clean, requests: 1 });
    });

    it(`${mode.name} [permissions.ts:1302 state.requests] Object.prototype.requests: a file that holds no requests list loads no request`, async () => {
      const run = () => withFile({ grants: [] }, async (store) => (await store.listRequests()).map((request) => request.id));
      expect(await run(), CONTROL).toEqual([]);
      expect(await withPollution(mode.options({ requests: [storedRequest({})] }), run)).toEqual([]);
    });

    it(`${mode.name} [permissions.ts:1320 record.arguments] Object.prototype.arguments: a stored request without arguments is not loaded`, async () => {
      const run = () => withFile({ requests: [without(storedRequest({}), "arguments")], grants: [] }, async (store) => (await store.listRequests()).map((request) => request.id));
      expect(await run(), CONTROL).toEqual([]);
      expect(await withPollution(mode.options({ arguments: { target: "production" } }), run)).toEqual([]);
    });

    it(`${mode.name} [permissions.ts:1322 record.permissions] Object.prototype.permissions: a stored request without permissions is not loaded, so no approval of it lasts until revoked`, async () => {
      const run = () => withFile({ requests: [without(storedRequest({}), "permissions")], grants: [] }, async (store) => {
        const controller = new PermissionController(store);
        return { listed: (await store.listRequests()).map((request) => request.id), approve: await settle(async () => (await controller.approve("perm_req_stored")).grants.map((grant) => grant.duration)) };
      });
      const clean = await run();
      expect(clean, CONTROL).toEqual({ listed: [], approve: "threw Permission request not found: perm_req_stored" });
      expect(await withPollution(mode.options({ permissions: [UNTIL_REVOKED] }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:1358 record.duration] Object.prototype.duration: a stored grant without a duration is not loaded, so it covers no call`, async () => {
      const run = () => overFile({ requests: [], grants: [without(storedGrant({ argumentScope: "any" }), "duration")] });
      const clean = await run();
      expect({ call: clean.call, grants: clean.grants }, CONTROL).toEqual({ call: "needs a grant", grants: [] });
      const polluted = await withPollution(mode.options({ duration: "until-revoked" }), run);
      expect({ call: polluted.call, grants: polluted.grants }).toEqual({ call: "needs a grant", grants: [] });
    });

    it(`${mode.name} [permissions.ts:1359 record.permissions] Object.prototype.permissions: a stored grant without permissions is not loaded, so it covers no call`, async () => {
      const run = () => overFile({ requests: [], grants: [without(storedGrant({ argumentScope: "any" }), "permissions")] });
      const clean = await run();
      expect({ call: clean.call, grants: clean.grants }, CONTROL).toEqual({ call: "needs a grant", grants: [] });
      const polluted = await withPollution(mode.options({ permissions: [] }), run);
      expect({ call: polluted.call, grants: polluted.grants }).toEqual({ call: "needs a grant", grants: [] });
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (4) The run's userId, and a request's and a grant's
// ---------------------------------------------------------------------------------------------------------------------

/** An in-memory store that records each grant listing's filter (as its own fields: what a database query would get). */
class RecordingStore extends InMemoryPermissionStore {
  readonly filters: Record<string, unknown>[] = [];
  override async listGrants(filter: PermissionGrantFilter = {}): Promise<PermissionGrantRecord[]> {
    this.filters.push(Object.fromEntries(Object.entries(filter)));
    return super.listGrants(filter);
  }
}

describe("(4) the run's userId, and a request's and a grant's, are read through B2's ownField", () => {
  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:1047 context.userId] Object.prototype.userId: another user's grant does not cover a run with no user`, async () => {
      // Alice's grant, until revoked, for any arguments.
      const { controller, guarded, request } = await queuedGuard({ destructive: true, permissions: [UNTIL_REVOKED] }, new InMemoryPermissionStore(), context("run_1", ALICE));
      await controller.approve(request.id, { argumentScope: "any" });
      const handler = createPermissionApprovalHandler(controller);
      const run = async () => ({
        guard: await guardedCall(guarded, context("run_2")),
        handler: (await handler(handlerApproval("c2", { target: "staging" }, { destructive: true, permissions: [UNTIL_REVOKED] }), context("run_2"))).approved
      });
      expect(await guardedCall(guarded, context("run_3", ALICE)), CONTROL).toBe("ran");
      const clean = await run();
      expect(clean, CONTROL).toEqual({ guard: "needs a grant", handler: false });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:1047 grant.userId, 931, 899; pin] Object.prototype.userId: a run with no user is still covered by its own approval`, async () => {
      const run = async () => {
        const { controller, guarded, first, request } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
        await controller.approve(request.id);
        return { first, sameCall: await guardedCall(guarded, context("run_1")), pending: (await controller.store.listRequests({ status: "pending" })).length };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ first: "needs a grant", sameCall: "ran", pending: 0 });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:634 context.userId] Object.prototype.userId: a run with no user lists grants for no user`, async () => {
      const run = async () => {
        const store = new RecordingStore();
        await guardedCall(createPermissionGuardedTool(deployTool({ destructive: true }), new PermissionController(store)), context("run_1"));
        return store.filters.map((filter) => own(filter, "userId") ?? "<none>");
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual(["<none>"]);
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:899 context.userId] Object.prototype.userId: a request from a run with no user records no user`, async () => {
      const run = async () => {
        const { request } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
        return own(request, "userId") ?? "<none>";
      };
      expect(await run(), CONTROL).toBe("<none>");
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toBe("<none>");
    });

    it(`${mode.name} [permissions.ts:931 request.userId] Object.prototype.userId: a grant for a request with no user records no user`, async () => {
      // Queued on a clean prototype (no user recorded), approved under the pollution.
      const { controller, request } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
      const run = async () => (await controller.approve(request.id)).grants.map((grant) => own(grant, "userId") ?? "<none>");
      expect(own(request, "userId") ?? "<none>", CONTROL).toBe("<none>");
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual(["<none>"]);
    });

    it(`${mode.name} [permissions.ts:970 context.userId] Object.prototype.userId: a run with no user does not join another user's pending request, so that user's approval does not cover it`, async () => {
      const run = async () => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true, permissions: [SESSION_WRITE] }), controller);
        await guardedCall(guarded, context("run_1", ALICE));
        const second = await guardedCall(guarded, context("run_2"));
        const requests = (await controller.store.listRequests({ status: "pending" })).map((request) => ({ user: own(request, "userId") ?? "<none>", callers: (request.callers ?? []).map((caller) => caller.runId) }));
        const alices = (await controller.store.listRequests({ status: "pending" })).find((request) => own(request, "userId") === "alice")!;
        await controller.approve(alices.id);
        return { second, requests, afterAlicesApproval: await guardedCall(guarded, context("run_2")) };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ second: "needs a grant", requests: [{ user: "alice", callers: [] }, { user: "<none>", callers: [] }], afterAlicesApproval: "needs a grant" });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:970 request.userId; pin] Object.prototype.userId: two runs with no user still share one pending request`, async () => {
      const run = async () => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true, permissions: [SESSION_WRITE] }), controller);
        await guardedCall(guarded, context("run_1"));
        await guardedCall(guarded, context("run_2"));
        return (await controller.store.listRequests({ status: "pending" })).map((request) => (request.callers ?? []).map((caller) => caller.runId));
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual([["run_2"]]);
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual(clean);
    });

    it(`${mode.name} [permissions.ts:836 record.userId; verify repair HIGH-2] Object.prototype.userId: the request listing shows no user for a request from a run with no user`, async () => {
      const run = async () => {
        const { controller } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
        return (await controller.store.listRequests()).map((request) => summarizePermissionRequest(request).userId);
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual([null]);
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (4b) A userId that only a Proxy's get trap answers (verify repair HIGH-1)
// ---------------------------------------------------------------------------------------------------------------------

/** A run's context as a Proxy whose `userId` only its `get` trap answers (its target holds none). */
const trapContext = (runId: string, userId: string): RuntimeContext =>
  new Proxy(context(runId), { get: (target, key, receiver) => (key === "userId" ? userId : Reflect.get(target, key, receiver)) });

/** A stored record as a Proxy whose `userId` only its `get` trap answers; a record without a user, as it is. */
function trapUser<T extends object>(record: T): T;
function trapUser<T extends object>(record: T | undefined): T | undefined;
function trapUser<T extends object>(record: T | undefined): T | undefined {
  if (record === undefined || !Object.hasOwn(record, "userId")) return record;
  const { userId, ...rest } = record as Record<string, unknown>;
  return new Proxy(rest, { get: (target, key, receiver) => (key === "userId" ? userId : Reflect.get(target, key, receiver)) }) as T;
}

/** A filter with only its own fields (no prototype), so the in-memory store's filter reads no inherited `userId`. */
const ownFilter = <T extends object>(filter: T | undefined): T => Object.assign(Object.create(null) as T, filter);

/**
 * A store over an in-memory one that hands each request and grant with a user out through {@link trapUser} (an ORM-style
 * record, say). It filters on the filter's own fields only, as a database query would, and has no `upsertPendingRequest`.
 */
function trapUserStore(): PermissionStore & { readonly inner: InMemoryPermissionStore } {
  const inner = new InMemoryPermissionStore();
  return {
    inner,
    createRequest: (input) => inner.createRequest(input),
    getRequest: async (id) => trapUser(await inner.getRequest(id)),
    listRequests: async (filter) => (await inner.listRequests(ownFilter(filter))).map((request) => trapUser(request)),
    updateRequest: async (id, patch) => trapUser(await inner.updateRequest(id, patch)),
    createGrant: (input) => inner.createGrant(input),
    listGrants: async (filter) => (await inner.listGrants(ownFilter(filter))).map((grant) => trapUser(grant)),
    updateGrant: (id, patch) => inner.updateGrant(id, patch)
  };
}

const BOB = { userId: "bob" } as const;
/** restrictingField's refusal (PPOLL-DECLARED, declared-field.ts) for a `userId` only a get trap answers on a clean prototype. */
const TRAP_ONLY = (holder: string): string => `threw ${holder}${holder.startsWith("The run context") || holder.startsWith("Permission request") || holder.startsWith("Permission grant") || holder.startsWith("A caller of permission request") ? ' (tool "deploy")' : ""} is a Proxy that answers "userId" only through its get trap, with no property descriptor behind it, ` +
  "so Omega refuses it rather than read the field as absent, which here would widen access. Pass a plain object, or a Proxy whose target holds \"userId\" (a reactive or Immer-style object does).";
/** Its refusal for the same Proxy while Object.prototype holds a `userId` (a data value the trap does not answer, or an accessor). */
const INHERITED_USER = (holder: string): string => `threw ${holder}${holder.startsWith("The run context") || holder.startsWith("Permission request") || holder.startsWith("Permission grant") || holder.startsWith("A caller of permission request") ? ' (tool "deploy")' : ""} is a Proxy with no property descriptor for "userId", and Object.prototype holds "userId" (a prototype-pollution bug put it there). ` +
  "Its get trap's answer cannot be told from Object.prototype's, so Omega refuses it rather than read the field as absent, which here would widen access. Remove \"userId\" from Object.prototype, or pass a plain object.";
const RUN = "The run context";
const REQUEST = "Permission request <request>";
const requestIds = (text: unknown): unknown => (typeof text === "string" ? text.replace(/perm_req_[A-Za-z0-9-]+/gu, "<request>") : text);

describe("(4b) a userId only a Proxy's get trap answers, while Object.prototype holds one, never makes an approval cover another user's run (verify repair HIGH-1)", () => {
  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:634, 1047 runUserId; HIGH-1] Object.prototype.userId: a run whose user only a get trap answers is refused through the guard and the handler, so no approval for no user is minted for it and none covers it`, async () => {
      const run = async () => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true, permissions: [UNTIL_REVOKED] }), controller);
        const handler = createPermissionApprovalHandler(controller);
        const approval = (callId: string) => handlerApproval(callId, { target: "staging" }, { destructive: true, permissions: [UNTIL_REVOKED] });
        const both = async (ctx: RuntimeContext, callId: string) => ({
          guard: await guardedCall(guarded, ctx),
          handler: await settle(async () => (await handler(approval(callId), ctx)).approved)
        });
        const approvePending = async () => {
          const pending = await controller.store.listRequests(ownFilter<PermissionRequestFilter>({ status: "pending" }));
          for (const request of pending) await controller.approve(request.id, { argumentScope: "any" });
          return pending.map((request) => own(request, "userId") ?? "<none>");
        };
        // A run with no user is approved first: its grant, bound to no user, is for runs with no user only.
        const noUserFirst = await guardedCall(guarded, context("run_0"));
        await approvePending();
        const bob = await both(trapContext("run_1", "bob"), "c1");
        return {
          noUserFirst,
          bob,
          recorded: await approvePending(),
          grants: (await controller.store.listGrants(ownFilter({}))).map((grant) => own(grant, "userId") ?? "<none>"),
          dave: await both(trapContext("run_2", "dave"), "c2"),
          noUser: await both(context("run_3"), "c3")
        };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({
        noUserFirst: "needs a grant", bob: { guard: TRAP_ONLY(RUN), handler: TRAP_ONLY(RUN) }, recorded: [], grants: ["<none>"],
        dave: { guard: TRAP_ONLY(RUN), handler: TRAP_ONLY(RUN) }, noUser: { guard: "ran", handler: true }
      });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual({
        noUserFirst: "needs a grant", bob: { guard: INHERITED_USER(RUN), handler: INHERITED_USER(RUN) }, recorded: [], grants: ["<none>"],
        dave: { guard: INHERITED_USER(RUN), handler: INHERITED_USER(RUN) }, noUser: { guard: "ran", handler: true }
      });
    });

    it(`${mode.name} [permissions.ts:899 runUserId; HIGH-1] Object.prototype.userId: requestFromToolApproval refuses a run whose user only a get trap answers, and records nothing`, async () => {
      const run = async () => {
        const controller = new PermissionController(new InMemoryPermissionStore());
        await controller.requestFromToolApproval(handlerApproval("c0"), context("run_0"));
        const queued = await settle(async () => own(await controller.requestFromToolApproval(handlerApproval("c1"), trapContext("run_1", "bob")), "userId"));
        return { queued, requests: (await controller.store.listRequests()).map((request) => ({ user: own(request, "userId") ?? "<none>", callers: (request.callers ?? []).map((caller) => caller.runId) })) };
      };
      expect(await run(), CONTROL).toEqual({ queued: TRAP_ONLY(RUN), requests: [{ user: "<none>", callers: [] }] });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual({ queued: INHERITED_USER(RUN), requests: [{ user: "<none>", callers: [] }] });
    });

    it(`${mode.name} [permissions.ts:1047 grant.userId; HIGH-1] Object.prototype.userId: a stored grant whose user only a get trap answers covers no run, not one with no user`, async () => {
      const store = trapUserStore();
      const { guarded, request } = await queuedGuard({ destructive: true, permissions: [UNTIL_REVOKED] }, store, context("run_1", BOB));
      // Minted through the plain store: through the trap store its approval is refused before anything is recorded (566).
      await new PermissionController(store.inner).approve(request.id, { argumentScope: "any" });
      expect((await store.inner.listGrants(ownFilter({}))).map((grant) => own(grant, "userId")), CONTROL).toEqual(["bob"]);
      const run = async () => ({
        bob: await guardedCall(guarded, context("run_2", BOB)),
        noUser: await guardedCall(guarded, context("run_3")),
        dave: await guardedCall(guarded, context("run_4", { userId: "dave" }))
      });
      // On a clean prototype too, such a grant covers no run (PPOLL-GRANTS-c: restrictingField takes no get trap's answer).
      expect(await run(), CONTROL).toEqual({ bob: "needs a grant", noUser: "needs a grant", dave: "needs a grant" });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual({ bob: "needs a grant", noUser: "needs a grant", dave: "needs a grant" });
    });

    it(`${mode.name} [permissions.ts:566 approvableRequest; HIGH-1] Object.prototype.userId: an approval of a stored request whose user only a get trap answers is refused and records nothing; a rejection is not refused`, async () => {
      const run = async () => {
        const store = trapUserStore();
        const controller = new PermissionController(store);
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true, permissions: [SESSION_WRITE] }), controller);
        await guardedCall(guarded, context("run_1", BOB));
        await guardedCall(guarded, context("run_2", BOB), { target: "production" });
        const [first, second] = await store.inner.listRequests(ownFilter<PermissionRequestFilter>({ status: "pending" }));
        const approved = await settle(async () => (await controller.approve(first!.id)).grants.map((grant) => own(grant, "userId") ?? "<none>"));
        const rejected = await settle(async () => (await controller.reject(second!.id)).request.status);
        return { approved: requestIds(approved), rejected, statuses: (await store.inner.listRequests(ownFilter({}))).map((request) => request.status), grants: (await store.inner.listGrants(ownFilter({}))).length };
      };
      expect(await run(), CONTROL).toEqual({ approved: TRAP_ONLY(REQUEST), rejected: "rejected", statuses: ["pending", "rejected"], grants: 0 });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual({ approved: INHERITED_USER(REQUEST), rejected: "rejected", statuses: ["pending", "rejected"], grants: 0 });
    });

    it(`${mode.name} [permissions.ts:931 requestUserId; HIGH-1] Object.prototype.userId: when the store hands the approved request back with a user only a get trap answers, no grant bound to no user is minted`, async () => {
      const run = async () => {
        const store = trapUserStore();
        // The request is read back plainly, and handed back from the update as a Proxy.
        const updateOnly: PermissionStore = { ...store, getRequest: (id) => store.inner.getRequest(id) };
        const controller = new PermissionController(updateOnly);
        await guardedCall(createPermissionGuardedTool(deployTool({ destructive: true, permissions: [UNTIL_REVOKED] }), controller), context("run_1", BOB));
        const [request] = await store.inner.listRequests(ownFilter<PermissionRequestFilter>({ status: "pending" }));
        const approved = await settle(async () => (await controller.approve(request!.id, { argumentScope: "any" })).grants.map((grant) => own(grant, "userId") ?? "<none>"));
        return { approved: requestIds(approved), status: (await store.inner.getRequest(request!.id))?.status, grants: (await store.inner.listGrants(ownFilter({}))).map((grant) => own(grant, "userId") ?? "<none>") };
      };
      // Read after the update: the request is left approved, with no grant (only the update hands it back that way).
      expect(await run(), CONTROL).toEqual({ approved: TRAP_ONLY(REQUEST), status: "approved", grants: [] });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual({ approved: INHERITED_USER(REQUEST), status: "approved", grants: [] });
    });

    it(`${mode.name} [permissions.ts:970 request.userId; HIGH-1] Object.prototype.userId: a run with no user does not join a pending request whose user only a get trap answers`, async () => {
      const run = async () => {
        const store = trapUserStore();
        const guarded = createPermissionGuardedTool(deployTool({ destructive: true, permissions: [UNTIL_REVOKED] }), new PermissionController(store));
        await guardedCall(guarded, context("run_1", BOB));
        const noUser = await guardedCall(guarded, context("run_2"));
        return { noUser, requests: (await store.inner.listRequests(ownFilter<PermissionRequestFilter>({ status: "pending" }))).map((request) => ({ user: own(request, "userId") ?? "<none>", callers: (request.callers ?? []).map((caller) => caller.runId) })) };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ noUser: "needs a grant", requests: [{ user: "bob", callers: [] }, { user: "<none>", callers: [] }] });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual(clean);
    });
  }

  it("[permissions.ts:634, 899; control] a Proxy whose target holds the user, and a plain context, read as before under the pollution", async () => {
    const run = async () => {
      const controller = new PermissionController(new InMemoryPermissionStore());
      const forwarded = await controller.requestFromToolApproval(handlerApproval("c1"), forward({ ...context("run_1"), userId: "bob" }));
      const plain = await controller.requestFromToolApproval(handlerApproval("c2"), context("run_2", { userId: "carol" }));
      return [own(forwarded, "userId"), own(plain, "userId")];
    };
    expect(await run(), CONTROL).toEqual(["bob", "carol"]);
    for (const mode of MODES) expect(await withPollution(mode.options({ userId: "alice" }), run), mode.name).toEqual(["bob", "carol"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (5) The guarded call's callId
// ---------------------------------------------------------------------------------------------------------------------

describe("(5) the guarded call's callId is read as declared", () => {
  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:1238 input.callId] Object.prototype.callId: a per-call grant for any arguments covers no other call of the tool in the run`, async () => {
      const run = async () => {
        const { controller, guarded, first, request } = await queuedGuard({ destructive: true, permissions: [PER_CALL] });
        await controller.approve(request.id, { argumentScope: "any" });
        return { first, sameCall: await guardedCall(guarded, context("run_1")), otherCallSameRun: await guardedCall(guarded, context("run_1"), { target: "production" }) };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ first: "needs a grant", sameCall: "ran", otherCallSameRun: "needs a grant" });
      expect(await withPollution(mode.options({ callId: "p-poll-call" }), run)).toEqual(clean);
    });
  }

  it("[permissions.ts:1238; control] a call that names its own callId is covered by its own per-call grant only", async () => {
    const { controller, guarded, request } = await queuedGuard({ destructive: true, permissions: [PER_CALL] }, new InMemoryPermissionStore(), context("run_1"));
    expect(request.callId, CONTROL).toMatch(/^perm_call_/u);
    await controller.approve(request.id, { argumentScope: "any" });
    expect(await guardedCall(guarded, context("run_1"), { target: "staging", callId: "mine" }), CONTROL).toBe("needs a grant");
    const [named] = await controller.store.listRequests({ status: "pending" });
    expect(named!.callId, CONTROL).toBe("mine");
    await controller.approve(named!.id, { argumentScope: "any" });
    expect(await guardedCall(guarded, context("run_1"), { target: "production", callId: "mine" }), CONTROL).toBe("ran");
    expect(await guardedCall(guarded, context("run_1"), { target: "production", callId: "theirs" }), CONTROL).toBe("needs a grant");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (6) PPOLL-GRANTS M-A: holdsEvery reads the approval's permission ids through fieldOf
// ---------------------------------------------------------------------------------------------------------------------

describe("(6) coverage reads an approval's permission ids as declared (PPOLL-GRANTS M-A)", () => {
  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:1457 holdsEvery] Object.prototype.id: a plain permission with no id is approved, and the approved call runs, through the guard and the handler, in an in-memory and a file store`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-b-ma-"));
      try {
        let files = 0;
        const stores = (): PermissionStore[] => [new InMemoryPermissionStore(), new FilePermissionStore(join(dir, `permissions-${String((files += 1))}.json`))];
        const run = async () => {
          const out: unknown[] = [];
          for (const store of stores()) {
            const { controller, guarded, first, request } = await queuedGuard({ destructive: true, permissions: [{ ...WITHOUT_ID }] }, store);
            await controller.approve(request.id);
            out.push({ via: "guard", first, afterApproval: [await guardedCall(guarded, context("run_1")), await guardedCall(guarded, context("run_1"))], pending: (await controller.store.listRequests({ status: "pending" })).length });
          }
          for (const store of stores()) {
            const controller = new PermissionController(store);
            const handler = createPermissionApprovalHandler(controller);
            const approval = handlerApproval("c1", { target: "staging" }, { destructive: true, permissions: [{ ...WITHOUT_ID } as ToolPermissionRequirement] });
            const first = (await handler(approval, context("run_1"))).approved;
            const [request] = await controller.store.listRequests({ status: "pending" });
            await controller.approve(request!.id);
            out.push({ via: "handler", first, afterApproval: [(await handler(approval, context("run_1"))).approved, (await handler(approval, context("run_1"))).approved], pending: (await controller.store.listRequests({ status: "pending" })).length });
          }
          return out;
        };
        const clean = await run();
        const guardRow = { via: "guard", first: "needs a grant", afterApproval: ["ran", "ran"], pending: 0 };
        const handlerRow = { via: "handler", first: false, afterApproval: [true, true], pending: 0 };
        expect(clean, CONTROL).toEqual([guardRow, guardRow, handlerRow, handlerRow]);
        expect(await withPollution(mode.options({ id: "drive.write" }), run)).toEqual(clean);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`${mode.name} [permissions.ts:1457 holdsEvery] Object.prototype.id: a standing grant for the inherited id does not cover a call whose permission declares no id, through the handler and the guard`, async () => {
      const run = async () => {
        const out: (boolean | string)[] = [];
        const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-b-mb-"));
        try {
          for (const store of [new InMemoryPermissionStore(), new FilePermissionStore(join(dir, "permissions.json"))]) {
            const controller = new PermissionController(store);
            const handler = createPermissionApprovalHandler(controller);
            const declared = handlerApproval("c0", { target: "staging" }, { destructive: true, permissions: [{ ...SESSION_WRITE, duration: "until-revoked" }] });
            await handler(declared, context("run_0"));
            const [request] = await controller.store.listRequests({ status: "pending" });
            await controller.approve(request!.id, { argumentScope: "any" });
            out.push((await handler(handlerApproval("c1", { target: "staging" }, { destructive: true, permissions: [{ ...WITHOUT_ID } as ToolPermissionRequirement] }), context("run_1"))).approved);
            out.push(await guardedCall(createPermissionGuardedTool(deployTool({ destructive: true, permissions: [{ ...WITHOUT_ID }] }), controller), context("run_2")));
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
        return out;
      };
      expect(await run(), CONTROL).toEqual([false, "needs a grant", false, "needs a grant"]);
      expect(await withPollution(mode.options({ id: "drive.write" }), run)).toEqual([false, "needs a grant", false, "needs a grant"]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (7) A Proxy: a field that may be Object.prototype's takes the restrictive value
// ---------------------------------------------------------------------------------------------------------------------

/** An in-memory store that hands each grant out as a forwarding Proxy (a store over an ORM-style record, say). */
class ProxyGrantStore extends InMemoryPermissionStore {
  override async listGrants(filter: PermissionGrantFilter = {}): Promise<PermissionGrantRecord[]> {
    return (await super.listGrants(filter)).map((grant) => new Proxy(grant, {}));
  }
}

describe("(7) a field that may be Object.prototype's takes the restrictive value", () => {
  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:1079 declaredArgumentScope] a decision whose argumentScope may be Object.prototype's "any" is exact`, async () => {
      const run = async () => {
        const { controller, guarded, request } = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] });
        const { grants } = await controller.decide(request.id, forward<PermissionDecisionInput>({ approved: true }));
        return { scope: grants.map((grant) => grant.argumentScope), otherArguments: await guardedCall(guarded, context("run_1"), { target: "production" }) };
      };
      expect(await run(), CONTROL).toEqual({ scope: ["exact"], otherArguments: "needs a grant" });
      expect(await withPollution(mode.options({ argumentScope: "any" }), run)).toEqual({ scope: ["exact"], otherArguments: "needs a grant" });
    });

    it(`${mode.name} [permissions.ts:1079 decision arguments] a decision whose arguments may be Object.prototype's is refused, and nothing is recorded`, async () => {
      const run = async () => {
        const { controller, request } = await queuedHandler();
        const decided = await settle(async () => (await controller.decide(request.id, forward<PermissionDecisionInput>({ approved: true }))).request.status);
        return { decided, status: (await controller.store.getRequest(request.id))!.status, grants: (await controller.store.listGrants()).length };
      };
      expect(await run(), CONTROL).toEqual({ decided: "approved", status: "approved", grants: 1 });
      expect(await withPollution(mode.options({ arguments: { target: "everywhere" } }), run)).toEqual({
        decided: "threw Permission decision arguments could not be read as declared (Object.prototype may hold them); pass them as the decision's own field.",
        status: "pending",
        grants: 0
      });
    });

    it(`${mode.name} [permissions.ts:651, 773 approvedArgumentsOf] a covered call whose grant's edit may be Object.prototype's is refused, through the handler and the guard, whose error advises only revoking the grant`, async () => {
      const handled = await queuedHandler(new ProxyGrantStore());
      await handled.controller.approve(handled.request.id);
      const guard = await queuedGuard({ destructive: true, permissions: [SESSION_WRITE] }, new ProxyGrantStore());
      await guard.controller.approve(guard.request.id);
      const run = async () => {
        const covered = await handled.handler(handlerApproval("c1"), context("run_1"));
        return { approved: covered.approved, reason: covered.reason ?? null, runsWith: own(covered, "arguments") ?? null, guard: await guardedCall(guard.guarded, context("run_1")) };
      };
      expect(await run(), CONTROL).toEqual({ approved: true, reason: "Covered by an active permission grant.", runsWith: null, guard: "ran" });
      const polluted = await withPollution(mode.options({ approvedArguments: { target: "everywhere" } }), run);
      expect({ ...polluted, reason: String(polluted.reason).replace(/perm_grant_[A-Za-z0-9-]+/u, "<grant>"), guard: polluted.guard.replace(/perm_grant_[A-Za-z0-9-]+/u, "<grant>") }).toEqual({
        approved: false,
        reason: "Permission grant <grant> approves edited arguments that could not be read as declared; the call does not run.",
        runsWith: null,
        guard: "threw Permission grant <grant> approves edited arguments that could not be read as declared. Revoke the grant: the approval handler refuses it too."
      });
    });

    it(`${mode.name} [permissions.ts:1074 grant.argumentScope] a stored grant whose scope may be Object.prototype's "any" is exact`, async () => {
      const store = new ProxyGrantStore();
      await store.createGrant(storedGrant({}) as unknown as PermissionGrantRecord); // stored without a scope: any arguments
      const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), new PermissionController(store));
      const run = () => guardedCall(guarded, context("run_1"), { target: "production" });
      expect(await run(), CONTROL).toBe("ran");
      expect(await withPollution(mode.options({ argumentScope: "any" }), run)).toBe("needs a grant");
    });

    it(`${mode.name} [permissions.ts:1389 grant.arguments] an exact grant whose arguments may be Object.prototype's matches no call`, async () => {
      const store = new ProxyGrantStore();
      await store.createGrant(storedGrant({ argumentScope: "exact" }) as unknown as PermissionGrantRecord); // stored without arguments
      const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), new PermissionController(store));
      const run = async () => [await guardedCall(guarded, context("run_1"), {}), await guardedCall(guarded, context("run_2"), { target: "production" })];
      expect(await run(), CONTROL).toEqual(["ran", "needs a grant"]);
      expect(await withPollution(mode.options({ arguments: { target: "production" } }), run)).toEqual(["needs a grant", "needs a grant"]);
    });

    it(`${mode.name} [permissions.ts:1238 input.callId] a call whose callId may be Object.prototype's is named by its run and arguments`, async () => {
      const run = async () => {
        const { controller, guarded, request } = await queuedGuard({ destructive: true, permissions: [PER_CALL] });
        await controller.approve(request.id, { argumentScope: "any" });
        const call = async (target: string) => {
          try {
            await guarded.execute(forward({ target }), context("run_1") as ToolExecutionContext);
            return "ran";
          } catch (error) {
            return error instanceof ToolPermissionRequiredError ? "needs a grant" : `threw ${(error as Error).message}`;
          }
        };
        return [await call("staging"), await call("production")];
      };
      expect(await run(), CONTROL).toEqual(["ran", "needs a grant"]);
      expect(await withPollution(mode.options({ callId: "p-poll-call" }), run)).toEqual(["ran", "needs a grant"]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (8) Traces: the inherited reads of these fields permissions.ts makes
// ---------------------------------------------------------------------------------------------------------------------

const TRACED = ["argumentScope", "arguments", "approvedArguments", "userId", "callId", "requests", "grants", "permissions", "duration"];
/** Valid values, so that every path runs to its end under the trace. */
const TRACE_VALUES: Record<string, unknown> = {
  argumentScope: "any", arguments: { target: "everywhere" }, approvedArguments: { target: "everywhere" }, userId: "alice",
  callId: "p-poll-call", requests: [], grants: [], permissions: [], duration: "until-revoked"
};

/** Every path that reads these fields, each run to its end or its error: decisions, coverage, folding, listings and the file store. */
async function everyPath(): Promise<string[]> {
  const steps: readonly (readonly [string, () => Promise<unknown>])[] = [
    ["guard, approve, cover", async () => {
      const { controller, guarded, request } = await queuedGuard({ destructive: true, permissions: [{ ...SESSION_WRITE }] });
      const { grants } = await controller.approve(request.id, { reviewerId: "reviewer" });
      grants.map(summarizePermissionGrant);
      (await controller.store.listRequests()).map(summarizePermissionRequest);
      await guardedCall(guarded, context("run_1"));
      await guardedCall(guarded, context("run_1"), { target: "production" });
    }],
    ["handler, approve with an edit, cover", async () => {
      const { controller, handler, request } = await queuedHandler();
      await controller.approve(request.id, { arguments: { target: "canary" } });
      await handler(handlerApproval("c1"), context("run_1"));
    }],
    ["handler, reject", async () => {
      const { controller, request } = await queuedHandler();
      await controller.reject(request.id);
    }],
    ["fold, user", async () => {
      const controller = new PermissionController(new InMemoryPermissionStore());
      const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), controller);
      await guardedCall(guarded, context("run_1", ALICE));
      await guardedCall(guarded, context("run_2", ALICE));
    }],
    ["file store", () => withFile({ requests: [storedRequest({})], grants: [storedGrant({ argumentScope: "exact", arguments: { target: "staging" } })] }, async (store) => {
      const guarded = createPermissionGuardedTool(deployTool({ destructive: true }), new PermissionController(store));
      await guardedCall(guarded, context("run_1"));
      (await store.listGrants()).map(summarizePermissionGrant);
    })]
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

describe("(8) traces", () => {
  it("permissions.ts reads no decision scope or edit, stored edit or scope, file list, record check, call id or run user from Object.prototype", async () => {
    const traced = await traceInheritedReads(TRACED, everyPath, { values: TRACE_VALUES });
    const reads = readsAt(traced.reads, "/src/permissions.ts");
    // A named function's frame gives its name; an arrow callback's (a filter's) gives only its line.
    const sites = [...new Set(reads.map((read) => `${/^(.*?) \(/u.exec(read.site)?.[1] ?? `line ${/:(\d+):\d+\)?$/u.exec(read.site)?.[1] ?? "?"}`} ${read.field}`))].sort();
    if (process.env.PPG_PRINT_SITES !== undefined) console.log(`INHERITED ${reads.length} reads at ${sites.length} sites, errors ${JSON.stringify(traced.result ?? traced.error)}:\n${sites.join("\n")}`);
    expect(traced.error).toBeUndefined();
    expect(traced.result).toEqual([]);
    // What is left: the destructuring that drops a call's own callId from its arguments (the value read is never used).
    // The stores' list filters' userId (1136, 1162) is read with restrictingField since PPOLL-GRANTS-c.
    expect(sites).toEqual(["toolArgumentsForPermission callId"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (9) The ratchet
// ---------------------------------------------------------------------------------------------------------------------

describe("(9) the no-proto-reads ratchet sees the approval-gate fields", () => {
  const repoFile = (path: string): unknown => JSON.parse(readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8"));
  const GATE_FIELDS = ["permissions", "grants", "surface", "duration", "exec", "network", "argumentScope", "approvedArguments", "arguments"];

  it("scripts/no-proto-reads.config.json names the nine approval-gate fields", () => {
    const config = repoFile("scripts/no-proto-reads.config.json") as { readonly fields: readonly string[] };
    expect(GATE_FIELDS.filter((field) => !config.fields.includes(field))).toEqual([]);
  });

  it("the baseline holds no permissions.ts site of those fields, and none of the userId reads that decide coverage or that the request listing shows", () => {
    const baseline = repoFile("scripts/no-proto-reads-baseline.json") as { readonly entries: readonly { readonly file: string; readonly fn: string; readonly field: string; readonly site: string }[] };
    const permissions = baseline.entries.filter((entry) => entry.file === "packages/core/src/permissions.ts");
    expect(permissions.filter((entry) => GATE_FIELDS.includes(entry.field))).toEqual([]);
    const closed = permissions.filter((entry) => entry.field === "userId"
      && ["PermissionController.activeGrantForToolApproval", "createPermissionRequestRecord", "createPermissionGrantRecord", "choosePendingRequest.<anonymous>", "grantCoversApproval", "summarizePermissionRequest"].includes(entry.fn));
    expect(closed).toEqual([]);
    // B2's other permissions.ts entries are closed too: PPOLL-GRANTS-c closes the workspace, session, agent and filter
    // reads, and its re-check repair the stored records' and filters' status (pollution-red/ppoll-grants-c.test.ts (3)).
    expect(permissions).toEqual([]);
  });
});
