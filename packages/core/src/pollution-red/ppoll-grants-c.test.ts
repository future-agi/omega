/**
 * PPOLL-GRANTS-c (lead ruling 256, a 4d release blocker, and lead ruling 261 (5)): under a polluted Object.prototype, in a
 * process that never calls hardenIntrinsics(), an approval can only narrow. At 39b82721d (PPOLL-GRANTS-b) permissions.ts
 * read the run's `userId` with B2's `ownField` plus a `fieldOf` test, and still read these through the prototype chain;
 * each case names its read (line numbers as at 39b82721d, unchanged here: every edit above the appended block is
 * line-neutral):
 *
 * 1. restrictingField's rule (PPOLL-DECLARED, declared-field.ts) for the run's, a request's and a grant's `userId`: a
 *    transparent Proxy context (Vue's `reactive()`, `mutableHandlers` shape) reads as its target, and a Proxy is never read
 *    as having no user while Object.prototype holds a Proxy trap's name (PPOLL-GRANTS-b check MEDIUM-A: with
 *    `getOwnPropertyDescriptor` and `get` there, a forwarding Proxy whose target holds bob read as no user, so a grant bound
 *    to no user covered bob's run);
 * 2a. `workspaceId` on every hop: the run's (633-635, 900, 971, 1050), a request's (932, 971), a grant's (1050), the stores'
 *    list filters (1139, 1165) and the listing (837). An inherited `workspaceId` let a workspace-bound grant cover a run
 *    that names no workspace, folded such a run into that workspace's pending request, bound its grant to that
 *    workspace, hid the run's own grants from the filter, listed a record without one for that workspace, and was listed
 *    for its request;
 * 2b. a decision's `approved` (559-577, 1085): `decide(id, {})` under `Object.prototype.approved = true` approved;
 * 2c. the listings every review display reads (summarizePermissionRequest 834-837 and 851, summarizePermissionGrant
 *    866-867; `omega permissions --json` and the chat's read-only permissions receipts print these);
 * 2d. `sessionId` and the agent id where they bind a grant: the run's (633, 897-898, 962, 978, 983,
 *    1041, 1066), a request's and a caller's (928-929, 962, 969, 978, 1005), a grant's (1041, 1066), the stores' list
 *    filters (1133, 1156, 1159) and the file store's checks (1317-1318, 1336, 1355-1356). An inherited `sessionId` let a
 *    session grant cover a run that names no session and minted a session grant for that session when such a run folded
 *    into a pending request; an inherited `agent` or agent `id` let that agent's grant cover a run whose agent names none;
 *    a store file's record without them loaded with the inherited ones.
 * 4. The very value Object.prototype holds (lead ruling 249, PPOLL-DECLARED-b; this commit's verify HIGH-1): at 7589437ec
 *    restrictingField was copied from PPOLL-DECLARED at 2367fb659, which read a Proxy that lacks the field and whose get
 *    trap answers exactly Object.prototype's data value as not holding it. Under `Object.prototype.userId = bob`, approving
 *    bob's request handed back as such a Proxy minted a grant bound to no user, which then covered every run with no user;
 *    such a grant of bob's covered a run with no user, and such a run (user or workspace) was covered by a grant bound to
 *    none. 39b82721d refused the user cases; PPOLL-DECLARED-b's restrictingField (3c47bf7f86) refuses them all.
 *
 * 5. The repair check's HIGHs (lead ruling 309 (8)-(10)): a stored request's and grant's `status` and a list filter's
 *    (permissions.ts 563, 1041, 1124, 1148, 1150, 1312, 1351), a request's `callers` (549, 849, 973, 977, 1012, 1325,
 *    approvableRequest), the syscall capability set (capabilities.ts 37), an access role's `grants` and a policy's
 *    `defaultDecision` (operation-authorization.ts 88, 97, 210-211; syscall/table.ts 231), the container network
 *    (sandbox-docker/provider.ts 265, 721), a run with no agent (runAgentId), and a personal process's permission sync
 *    (personal-process.ts 414-427). At 82afb721ab each polluted case granted or widened, or the sync threw and stored
 *    nothing. (5f), the repair's repair (outside the 162, the class of the re-check's defaultDecision): an access policy's
 *    `roles`, a role's `role`, a grant's `resource`, `actions` and `resourceIds`, the request's `resource`, `action` and
 *    `resourceId`, and the principal's `roles` (operation-authorization.ts 89, 95-96, 108, 195-201, 208-209, 222-226,
 *    353-360; syscall/table.ts 230, 237, 240). At a1e61b5392 each polluted case allowed what a clean prototype refuses or
 *    denies (the inherited `resourceIds` narrowed instead). (5g), the final check's HIGH-A and MEDIUM-B (reviewer rows,
 *    lead ruling 322): a syscall requirement's own `surface` and `grants` (capabilities.ts 38-42), the authorization
 *    record's and its reasons' `action`, `resource` and `resourceId` (operation-authorization.ts 102, 109, 115-117), and
 *    the validator's own `resourceIds` (200-201, LOW-4). At dbf016eff7 each polluted requirement case granted
 *    terminal:execute and the broker allowed exec, and each record named an inherited field.
 *
 * `runId` and `traceId` are not in this lane (lead ruling 261: GRANTS-d, after Tuesday). Each polluted case runs in the
 * modes named, after a control on a clean prototype (labelled). No case calls hardenIntrinsics(). No model call, no network.
 */
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readsAt, traceInheritedReads, withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { writeStoreFile } from "../../../../scripts/lib/store-text.mjs";
import {
  FilePermissionStore,
  InMemoryPermissionStore,
  PermissionController,
  ToolPermissionRequiredError,
  createPermissionApprovalHandler,
  createPermissionGuardedTool,
  summarizePermissionGrant,
  summarizePermissionRequest,
  type PermissionGrantRecord,
  type PermissionRequestRecord,
  type PermissionStore
} from "../permissions.js";
import { InMemoryPersonalAgentProcessStore, PersonalAgentProcessController } from "../personal-process.js";
import { InMemoryOmegaAuditLogStore } from "../audit-log-store.js";
import { createContainerSandboxProvider } from "../harness-os/sandbox-docker/provider.js";
import { capabilitiesFromAllowedTools, createSyscallSandboxBroker, createSyscallTable } from "../harness-os/syscall/index.js";
import { authorizeOmegaOperation, parseOmegaAccessPolicy } from "../operation-authorization.js";
import type { AgentSpec, JsonObject, RuntimeContext, ToolAnnotations, ToolApprovalRequest, ToolDefinition, ToolExecutionContext, ToolPermissionRequirement } from "../types.js";

const CONTROL = "control, clean prototype";
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
const NONE = "<none>";
const ownOr = (value: object, field: string): unknown => own(value, field) ?? NONE;
/** A filter that holds only its own fields (no prototype), so a test's own listing reads nothing inherited. */
const plainFilter = <T extends object>(fields: T): T => Object.assign(Object.create(null) as T, fields);

type Mode = { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions };
/** A field polluted as a data property, as a JSON merge writes it, and as an accessor. */
const MODES: readonly Mode[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
/** Proxy trap names polluted as data properties and as accessors (the harness defines them in the order given). */
const TRAP_MODES: readonly Mode[] = [MODES[0]!, MODES[2]!];

const AGENT: AgentSpec = { id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: ["deploy"], sandbox: { mode: "none" } };
type Extra = { readonly userId?: string; readonly workspaceId?: string; readonly sessionId?: string | null; readonly agent?: object | null };
/**
 * A run's context: its own session (unless `sessionId: null`), the agent (unless `agent: null`), and a user or workspace
 * only when named. Built from literals, never by assignment, so an accessor on Object.prototype cannot swallow a field.
 */
function context(runId: string, extra: Extra = {}): RuntimeContext {
  const named = (key: keyof Extra): unknown => (Object.hasOwn(extra, key) ? extra[key] : undefined); // the test runs polluted
  return {
    runId, traceId: `trace_${runId}`,
    ...(named("agent") !== null ? { agent: named("agent") ?? AGENT } : {}),
    ...(named("sessionId") !== null ? { sessionId: named("sessionId") ?? `session_${runId}` } : {}),
    ...(named("userId") !== undefined ? { userId: named("userId") } : {}),
    ...(named("workspaceId") !== undefined ? { workspaceId: named("workspaceId") } : {})
  } as unknown as RuntimeContext;
}

const reactiveCache = new WeakMap<object, object>();
/** Vue 3's `reactive()` as its `mutableHandlers` shape it (PPOLL-DECLARED's test helper): forwarding traps, nested objects wrapped on read, no descriptor trap. */
function reactive<T extends object>(target: T): T {
  const cached = reactiveCache.get(target);
  if (cached !== undefined) return cached as T;
  const proxy = new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver) as unknown;
      return value !== null && typeof value === "object" ? reactive(value) : value;
    },
    set: (object, key, value, receiver) => Reflect.set(object, key, value, receiver),
    has: (object, key) => Reflect.has(object, key),
    ownKeys: (object) => Reflect.ownKeys(object),
    deleteProperty: (object, key) => Reflect.deleteProperty(object, key)
  });
  reactiveCache.set(target, proxy);
  return proxy;
}
/** A transparent Proxy with an empty handler: every trap is the default, so it forwards to its target. */
const forward = <T extends object>(target: T): T => new Proxy(target, {}) as T;
/** `record` as a Proxy whose `fields` exist only through its `get` trap (its target holds none of them). */
function trapOnly<T extends object>(record: T, fields: readonly string[]): T {
  const answers = Object.fromEntries(fields.filter((field) => Object.hasOwn(record, field)).map((field) => [field, (record as Record<string, unknown>)[field]]));
  const target = Object.fromEntries(Object.entries(record).filter(([key]) => !fields.includes(key)));
  return new Proxy(target, { get: (object, key, receiver) => (typeof key === "string" && Object.hasOwn(answers, key) ? answers[key] : Reflect.get(object, key, receiver)) }) as T;
}

const UNTIL_REVOKED: ToolPermissionRequirement = {
  id: "deploy.any", label: "Deploy", surface: "process", grants: ["execute"], scope: "workspace", reason: "Deploys.", risk: "high", duration: "until-revoked"
};
const SESSION: ToolPermissionRequirement = { ...UNTIL_REVOKED, id: "deploy.session", duration: "session" };
const ANNOTATIONS = { destructive: true, permissions: [UNTIL_REVOKED] };

function deployTool(annotations: object = ANNOTATIONS): ToolDefinition {
  return { name: "deploy", description: "Deploy a build.", inputSchema: { type: "object", properties: { target: { type: "string" } } }, annotations: annotations as ToolAnnotations, execute: () => ({ deployed: true }) };
}
const approvalFor = (callId: string, annotations: object = ANNOTATIONS): ToolApprovalRequest => ({
  id: `approval_${callId}`, toolName: "deploy", callId, arguments: { target: "staging" }, reason: "Asks.", annotations: annotations as ToolAnnotations
});

/** A call's outcome: "ran", "needs a grant", or the error it threw. */
async function settle(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    return error instanceof ToolPermissionRequiredError ? "needs a grant" : `threw ${(error as Error).message}`;
  }
}
const requestIds = (text: unknown): unknown => (typeof text === "string" ? text.replace(/perm_req_[A-Za-z0-9-]+/gu, "<request>").replace(/perm_grant_[A-Za-z0-9-]+/gu, "<grant>") : text);

/** One store kind per case run: in memory, or a fresh file. */
type StoreKind = { readonly name: string; readonly make: () => Promise<{ readonly store: PermissionStore; readonly done: () => Promise<void> }> };
const STORES: readonly StoreKind[] = [
  { name: "in-memory", make: async () => ({ store: new InMemoryPermissionStore(), done: async () => undefined }) },
  {
    name: "file", make: async () => {
      const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-c-"));
      return { store: new FilePermissionStore(join(dir, "permissions.json")), done: () => rm(dir, { recursive: true, force: true }) };
    }
  }
];

/** A store over `inner` with some methods replaced (an ORM-style store that hands records out as Proxies, say); no `upsertPendingRequest`. */
function storeOver(inner: PermissionStore, replaced: Partial<PermissionStore> = {}): PermissionStore {
  return {
    createRequest: (input) => inner.createRequest(input), getRequest: (id) => inner.getRequest(id), listRequests: (filter) => inner.listRequests(filter),
    updateRequest: (id, patch) => inner.updateRequest(id, patch), createGrant: (input) => inner.createGrant(input), listGrants: (filter) => inner.listGrants(filter),
    updateGrant: (id, patch) => inner.updateGrant(id, patch), ...replaced
  };
}
/** Hands each stored request (from `getRequest`) and grant (from `listGrants`) out with `fields` only a get trap answers. */
const trappedStore = (inner: PermissionStore, fields: readonly string[]): PermissionStore => storeOver(inner, {
  getRequest: async (id) => { const record = await inner.getRequest(id); return record === undefined ? undefined : trapOnly(record, fields); },
  listGrants: async (filter) => (await inner.listGrants(filter)).map((record) => trapOnly(record, fields))
});

/** A guarded `deploy` and an approval handler over one controller; `call` runs both for one context. */
function gate(store: PermissionStore, annotations: object = ANNOTATIONS) {
  const controller = new PermissionController(store);
  const guarded = createPermissionGuardedTool(deployTool(annotations), controller);
  const handler = createPermissionApprovalHandler(controller);
  let calls = 0;
  const call = async (ctx: RuntimeContext) => ({
    guard: requestIds(await settle(async () => { await guarded.execute({ target: "staging" }, ctx as ToolExecutionContext); return "ran"; })),
    handler: requestIds(await settle(async () => (await handler(approvalFor(`h${++calls}`, annotations), ctx)).approved))
  });
  /** Queues `ctx`'s call through the guard and approves it, as a reviewer would (until revoked, any arguments). */
  const approveFor = async (ctx: RuntimeContext) => {
    await settle(async () => guarded.execute({ target: "staging" }, ctx as ToolExecutionContext));
    for (const request of await store.listRequests(plainFilter({ status: "pending" as const }))) await controller.approve(request.id, { argumentScope: "any" });
  };
  return { controller, guarded, handler, call, approveFor };
}

/** restrictingField's refusals (PPOLL-DECLARED declared-field.ts `getTrapOnlyRefusal`, with its outcome clause). */
const OUTCOME = "Omega refuses it rather than read the field as absent, which here would widen access";
const TRAP_ONLY = (holder: string, field: string): string => `threw ${holder}${holder.startsWith("The run context") || holder.startsWith("Permission request") || holder.startsWith("Permission grant") || holder.startsWith("A caller of permission request") ? ' (tool "deploy")' : ""} is a Proxy that answers "${field}" only through its get trap, with no property descriptor behind it, so ${OUTCOME}. ` +
  `Pass a plain object, or a Proxy whose target holds "${field}" (a reactive or Immer-style object does).`;
const INHERITED_FIELD = (holder: string, field: string): string => `threw ${holder}${holder.startsWith("The run context") || holder.startsWith("Permission request") || holder.startsWith("Permission grant") || holder.startsWith("A caller of permission request") ? ' (tool "deploy")' : ""} is a Proxy with no property descriptor for "${field}", and Object.prototype holds "${field}" (a prototype-pollution bug put it there). ` +
  `Its get trap's answer cannot be told from Object.prototype's, so ${OUTCOME}. Remove "${field}" from Object.prototype, or pass a plain object.`;
const INHERITED_TRAP = (holder: string, trap: string, field: string): string => `threw ${holder}${holder.startsWith("The run context") || holder.startsWith("Permission request") || holder.startsWith("Permission grant") || holder.startsWith("A caller of permission request") ? ' (tool "deploy")' : ""} is a Proxy, and Object.prototype holds "${trap}", which every Proxy handler without its own "${trap}" trap uses as one. ` +
  `What the Proxy answers for "${field}" cannot be trusted, so ${OUTCOME}. Remove "${trap}" from Object.prototype (a prototype-pollution bug put it there), or pass a plain object.`;
const INHERITED_APPROVAL = "threw The permission decision holds no approved of its own, and Object.prototype holds one (a prototype-pollution bug put it there). " +
  "decide refuses it rather than approve or reject on that value, and records nothing. Pass approved: true or false as the decision's own field.";
const RUN = "The run context";
const REQUEST = "Permission request <request>";
/** runAgentId's refusal of a run context that holds no agent of its own (re-check HIGH-3, lead ruling 309 (9)). */
const NO_AGENT = "threw The run context holds no agent of its own, so the permission controller cannot tell whose grants apply; pass the run's agent in its context.";

// ---------------------------------------------------------------------------------------------------------------------
// (1) restrictingField's rule for the run's, a request's and a grant's userId
// ---------------------------------------------------------------------------------------------------------------------

describe("(1) the run's user is read by restrictingField's rule: a transparent Proxy reads as its target, and none is read as having no user", () => {
  it("[permissions.ts:634, 899, 1047 runUserId; lead ruling 256 (1)] a Vue-reactive context over a real object with userId ada is honoured on a clean prototype, and under Object.prototype.userId", async () => {
    const run = async () => {
      const { store, done } = await STORES[0]!.make();
      try {
        const { call, approveFor } = gate(store);
        await approveFor(context("run_0", { userId: "ada" }));
        const recorded = await new PermissionController(new InMemoryPermissionStore()).requestFromToolApproval(approvalFor("c9"), reactive(context("run_9", { userId: "ada" })));
        return { recorded: ownOr(recorded, "userId"), ada: await call(reactive(context("run_1", { userId: "ada" }))), bob: await call(reactive(context("run_2", { userId: "bob" }))) };
      } finally {
        await done();
      }
    };
    const expected = { recorded: "ada", ada: { guard: "ran", handler: true }, bob: { guard: "needs a grant", handler: false } };
    expect(await run(), CONTROL).toEqual(expected);
    for (const mode of MODES) expect(await withPollution(mode.options({ userId: "alice" }), run), mode.name).toEqual(expected);
  });

  it("[permissions.ts:634, 899 runUserId; re-check LOW-2, lead ruling 309 (6)] a Vue-reactive context over a real object with no userId runs under a grant bound to no user on a clean prototype, and is refused by name under Object.prototype.userId in every mode", async () => {
    const run = async () => {
      const { call, approveFor } = gate(new InMemoryPermissionStore());
      await approveFor(context("run_0"));
      return await call(reactive(context("run_1")));
    };
    expect(await run(), CONTROL).toEqual({ guard: "ran", handler: true });
    const refused = INHERITED_FIELD(RUN, "userId");
    for (const mode of MODES) expect(await withPollution(mode.options({ userId: "alice" }), run), mode.name).toEqual({ guard: refused, handler: refused });
  });

  for (const store of STORES) {
    for (const mode of TRAP_MODES) {
      it(`${mode.name} ${store.name} [permissions.ts:633-634, 899 runAgentId, runUserId; GRANTS-b check MEDIUM-A] Object.prototype.getOwnPropertyDescriptor and get: a forwarding Proxy context whose target holds bob is refused, never read as having no user, so a grant bound to no user does not cover it`, async () => {
        const hideUser = function (target: object, key: PropertyKey, receiver: unknown): unknown { return key === "userId" ? undefined : Reflect.get(target, key, receiver); };
        const noDescriptor = function (): undefined { return undefined; };
        const { store: permissions, done } = await store.make();
        try {
          const { call, approveFor } = gate(permissions);
          await approveFor(context("run_0")); // a grant bound to no user, until revoked, any arguments
          const bob = () => forward(context("run_1", { userId: "bob" }));
          const run = async () => ({ bob: await call(bob()), recorded: requestIds(await settle(async () => ownOr(await new PermissionController(new InMemoryPermissionStore()).requestFromToolApproval(approvalFor("c9"), bob()), "userId"))) });
          expect(await run(), CONTROL).toEqual({ bob: { guard: "needs a grant", handler: false }, recorded: "bob" });
          const refused = INHERITED_TRAP(RUN, "getOwnPropertyDescriptor", "agent");
          expect(await withPollution(mode.options({ getOwnPropertyDescriptor: noDescriptor, get: hideUser }), run)).toEqual({ bob: { guard: refused, handler: refused }, recorded: refused });
          // Object.prototype.get alone: the fields the target holds are read through its descriptors (bob's agent and user),
          // and one it lacks (its workspaceId) cannot be compared through the trap, so the run is refused there: never a run
          // with no user.
          const lacking = INHERITED_TRAP(RUN, "get", "workspaceId");
          expect(await withPollution(mode.options({ get: hideUser }), run), "get alone").toEqual({ bob: { guard: lacking, handler: lacking }, recorded: lacking });
        } finally {
          await done();
        }
      });
    }
  }

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:836 summarizePermissionRequest; 1047 grant.userId] Object.prototype.userId: a stored request or grant whose user only a get trap answers is never listed or matched as having no user`, async () => {
      const inner = new InMemoryPermissionStore();
      const { approveFor } = gate(inner);
      await approveFor(context("run_0", { userId: "bob" }));
      // A permission bob's grant does not hold, so this call is queued.
      await settle(async () => gate(inner, { destructive: true, permissions: [SESSION] }).guarded.execute({ target: "staging" }, context("run_1", { userId: "bob" }) as ToolExecutionContext));
      const [request] = await inner.listRequests(plainFilter({ status: "pending" as const }));
      const [grant] = await inner.listGrants(plainFilter({}));
      const run = async () => ({
        listing: requestIds(await settle(async () => summarizePermissionRequest(trapOnly(request!, ["userId"])).userId)),
        noUserRun: (await gate(trappedStore(inner, ["userId"])).call(context("run_2"))).guard
      });
      expect(await run(), CONTROL).toEqual({ listing: TRAP_ONLY(REQUEST, "userId"), noUserRun: "needs a grant" });
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual({ listing: INHERITED_FIELD(REQUEST, "userId"), noUserRun: "needs a grant" });
      expect(own(grant!, "userId")).toBe("bob");
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (2a) workspaceId on every hop
// ---------------------------------------------------------------------------------------------------------------------

describe("(2a) workspaceId is read by restrictingField's rule on every hop", () => {
  for (const store of STORES) {
    for (const mode of MODES) {
      it(`${mode.name} ${store.name} [permissions.ts:635, 1050 context.workspaceId; 900] Object.prototype.workspaceId: a workspace-bound standing grant does not cover a run that names no workspace, and that run's request records none`, async () => {
        const { store: permissions, done } = await store.make();
        try {
          const { call, approveFor, controller } = gate(permissions);
          await approveFor(context("run_0", { workspaceId: "acme" }));
          const run = async () => {
            const result = { noWorkspace: await call(context("run_1")), acme: await call(context("run_2", { workspaceId: "acme" })) };
            const pending = await controller.store.listRequests(plainFilter({ status: "pending" as const }));
            const recorded = pending.map((request) => ownOr(request, "workspaceId"));
            for (const request of pending) await controller.reject(request.id);
            return { ...result, recorded };
          };
          const expected = { noWorkspace: { guard: "needs a grant", handler: false }, acme: { guard: "ran", handler: true }, recorded: [NONE] };
          expect(await run(), CONTROL).toEqual(expected);
          expect(await withPollution(mode.options({ workspaceId: "acme" }), run)).toEqual(expected);
        } finally {
          await done();
        }
      });
    }
  }

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:635, 900 runWorkspaceId] Object.prototype.workspaceId: a run whose workspaceId only a get trap answers is refused through the guard and the handler, and nothing is queued`, async () => {
      const { call, controller } = gate(new InMemoryPermissionStore());
      const run = async () => ({ ...(await call(trapOnly(context("run_1", { workspaceId: "acme" }), ["workspaceId"]))), queued: (await controller.store.listRequests()).length });
      const clean = TRAP_ONLY(RUN, "workspaceId");
      expect(await run(), CONTROL).toEqual({ guard: clean, handler: clean, queued: 0 });
      const polluted = INHERITED_FIELD(RUN, "workspaceId");
      // A value the trap does not answer, and the very value it answers: that one is refused too (lead ruling 249,
      // PPOLL-DECLARED-b), since the trap may answer it as its own; section (4) has the cases that would widen.
      expect(await withPollution(mode.options({ workspaceId: "other" }), run)).toEqual({ guard: polluted, handler: polluted, queued: 0 });
      expect(await withPollution(mode.options({ workspaceId: "acme" }), run), "the value the trap answers").toEqual({ guard: polluted, handler: polluted, queued: 0 });
    });

    it(`${mode.name} [permissions.ts:932 request.workspaceId] Object.prototype.workspaceId: a grant minted for a request that records no workspace is bound to none`, async () => {
      const run = async () => {
        const { controller, approveFor } = gate(new InMemoryPermissionStore());
        await approveFor(context("run_1"));
        return (await controller.store.listGrants(plainFilter({}))).map((grant) => ownOr(grant, "workspaceId"));
      };
      expect(await run(), CONTROL).toEqual([NONE]);
      expect(await withPollution(mode.options({ workspaceId: "acme" }), run)).toEqual([NONE]);
    });

    it(`${mode.name} [permissions.ts:971 request.workspaceId, context.workspaceId] Object.prototype.workspaceId: a run that names no workspace does not join a workspace's pending request`, async () => {
      const run = async () => {
        const store = new InMemoryPermissionStore();
        const { guarded } = gate(store);
        await settle(async () => guarded.execute({ target: "staging" }, context("run_1", { workspaceId: "acme" }) as ToolExecutionContext));
        await settle(async () => guarded.execute({ target: "staging" }, context("run_2") as ToolExecutionContext));
        return (await store.listRequests(plainFilter({ status: "pending" as const }))).map((request) => ({ workspace: ownOr(request, "workspaceId"), callers: (request.callers ?? []).map((caller) => caller.runId) }));
      };
      const expected = [{ workspace: "acme", callers: [] }, { workspace: NONE, callers: [] }];
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ workspaceId: "acme" }), run)).toEqual(expected);
    });

    it(`${mode.name} [permissions.ts:837 summarizePermissionRequest] Object.prototype.workspaceId and userId: the listing shows no workspace and no user for a request that records none`, async () => {
      const store = new InMemoryPermissionStore();
      await settle(async () => gate(store).guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
      const run = async () => (await store.listRequests(plainFilter({}))).map((request) => { const row = summarizePermissionRequest(request); return [row.userId, row.workspaceId]; });
      expect(await run(), CONTROL).toEqual([[null, null]]);
      expect(await withPollution(mode.options({ workspaceId: "acme", userId: "alice" }), run)).toEqual([[null, null]]);
    });
  }

  for (const store of STORES) {
    for (const mode of MODES) {
      it(`${mode.name} ${store.name} [permissions.ts:1139, 1165 filter.workspaceId, record.workspaceId] Object.prototype.workspaceId: a list filter neither hides the records that name another workspace nor lists the records that name none under that workspace`, async () => {
        const { store: permissions, done } = await store.make();
        try {
          const { approveFor } = gate(permissions);
          await approveFor(context("run_b", { workspaceId: "beta" })); // first: a grant bound to no workspace would cover beta's run
          await approveFor(context("run_0"));
          const { guarded } = gate(permissions, { destructive: true, permissions: [SESSION] }); // a permission no grant holds: queued
          await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
          await settle(async () => guarded.execute({ target: "staging" }, context("run_2", { workspaceId: "beta" }) as ToolExecutionContext));
          const run = async () => ({
            grants: (await permissions.listGrants({ status: "active" })).length,
            acmeGrants: (await permissions.listGrants({ workspaceId: "acme" })).length,
            requests: (await permissions.listRequests({ status: "pending" })).length,
            acmeRequests: (await permissions.listRequests({ workspaceId: "acme" })).length
          });
          const expected = { grants: 2, acmeGrants: 0, requests: 2, acmeRequests: 0 };
          expect(await run(), CONTROL).toEqual(expected);
          expect(await withPollution(mode.options({ workspaceId: "acme" }), run)).toEqual(expected);
        } finally {
          await done();
        }
      });
    }
  }

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:566 approvableRequest; 1050 grant.workspaceId] Object.prototype.workspaceId: a stored request or grant whose workspaceId only a get trap answers is neither approved nor matched`, async () => {
      const run = async () => {
        const inner = new InMemoryPermissionStore();
        const { controller, call } = gate(trappedStore(inner, ["workspaceId"]));
        await settle(async () => gate(inner).guarded.execute({ target: "staging" }, context("run_1", { workspaceId: "acme" }) as ToolExecutionContext));
        const [request] = await inner.listRequests(plainFilter({ status: "pending" as const }));
        const approved = requestIds(await settle(async () => (await controller.approve(request!.id)).grants.length));
        const status = (await inner.getRequest(request!.id))?.status;
        await new PermissionController(inner).approve(request!.id, { argumentScope: "any" });
        return { approved, status, acmeRun: await call(context("run_2", { workspaceId: "acme" })) };
      };
      expect(await run(), CONTROL).toEqual({ approved: TRAP_ONLY(REQUEST, "workspaceId"), status: "pending", acmeRun: { guard: "needs a grant", handler: false } });
      expect(await withPollution(mode.options({ workspaceId: "other" }), run)).toEqual({ approved: INHERITED_FIELD(REQUEST, "workspaceId"), status: "pending", acmeRun: { guard: "needs a grant", handler: false } });
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (2b) A decision's approved
// ---------------------------------------------------------------------------------------------------------------------

describe("(2b) a decision's approved is read as declared", () => {
  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:559, 568, 577 input.approved] Object.prototype.approved = true: decide(id, {}) never approves; it is refused with a named reason and records nothing`, async () => {
      const run = async () => {
        const { controller, guarded } = gate(new InMemoryPermissionStore());
        await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
        const [request] = await controller.store.listRequests(plainFilter({ status: "pending" as const }));
        const decided = await settle(async () => (await controller.decide(request!.id, {} as never)).request.status);
        return { decided, status: (await controller.store.getRequest(request!.id))?.status, grants: (await controller.store.listGrants(plainFilter({}))).length };
      };
      expect(await run(), CONTROL).toEqual({ decided: "rejected", status: "rejected", grants: 0 });
      expect(await withPollution(mode.options({ approved: true }), run)).toEqual({ decided: INHERITED_APPROVAL, status: "pending", grants: 0 });
    });

    it(`${mode.name} [permissions.ts:559 declaredApproval; re-check LOW-1, lead ruling 309 (7)] Object.prototype.approved = false: decide(id, {}) is refused with the same named reason and records nothing, never rejected on that value`, async () => {
      const run = async () => {
        const { controller, guarded } = gate(new InMemoryPermissionStore());
        await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
        const [request] = await controller.store.listRequests(plainFilter({ status: "pending" as const }));
        const decided = await settle(async () => (await controller.decide(request!.id, {} as never)).request.status);
        return { decided, status: (await controller.store.getRequest(request!.id))?.status, grants: (await controller.store.listGrants(plainFilter({}))).length };
      };
      expect(await run(), CONTROL).toEqual({ decided: "rejected", status: "rejected", grants: 0 });
      expect(await withPollution(mode.options({ approved: false }), run)).toEqual({ decided: INHERITED_APPROVAL, status: "pending", grants: 0 });
    });

    it(`${mode.name} [permissions.ts:589-596 approve, reject; control] Object.prototype.approved: approve() and reject() decide as before`, async () => {
      const run = async () => {
        const { controller, guarded } = gate(new InMemoryPermissionStore());
        await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
        await settle(async () => guarded.execute({ target: "production" }, context("run_2") as ToolExecutionContext));
        const [first, second] = await controller.store.listRequests(plainFilter({ status: "pending" as const }));
        return [(await controller.approve(first!.id)).request.status, (await controller.reject(second!.id)).request.status];
      };
      expect(await run(), CONTROL).toEqual(["approved", "rejected"]);
      expect(await withPollution(mode.options({ approved: true }), run), "true").toEqual(["approved", "rejected"]);
      expect(await withPollution(mode.options({ approved: false }), run), "false").toEqual(["approved", "rejected"]);
    });
  }

  it("[permissions.ts:559 declaredApproval] a decision Proxy whose approved only a get trap answers is refused on a clean prototype, and records nothing", async () => {
    const { controller, guarded } = gate(new InMemoryPermissionStore());
    await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
    const [request] = await controller.store.listRequests(plainFilter({ status: "pending" as const }));
    expect(await settle(async () => (await controller.decide(request!.id, trapOnly({ approved: true }, ["approved"]))).request.status)).toBe(TRAP_ONLY("The permission decision", "approved"));
    expect((await controller.store.getRequest(request!.id))?.status).toBe("pending");
    expect((await controller.decide(request!.id, reactive({ approved: true }))).request.status, "a reactive decision that holds approved").toBe("approved");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (2d) sessionId and the agent id where they bind a grant
// ---------------------------------------------------------------------------------------------------------------------

describe("(2d) sessionId and the agent id are read by restrictingField's rule where they bind a grant", () => {
  for (const store of STORES) {
    for (const mode of MODES) {
      it(`${mode.name} ${store.name} [permissions.ts:1066 context.sessionId; 898] Object.prototype.sessionId: a session grant does not cover a run that names no session`, async () => {
        const { store: permissions, done } = await store.make();
        try {
          const { call, approveFor, controller } = gate(permissions, { destructive: true, permissions: [SESSION] });
          await approveFor(context("run_0", { sessionId: "session_victim" }));
          const run = async () => {
            const result = { noSession: await call(context("run_1", { sessionId: null })), victim: await call(context("run_2", { sessionId: "session_victim" })) };
            for (const request of await controller.store.listRequests(plainFilter({ status: "pending" as const }))) await controller.reject(request.id);
            return result;
          };
          const expected = { noSession: { guard: "needs a grant", handler: false }, victim: { guard: "ran", handler: true } };
          expect(await run(), CONTROL).toEqual(expected);
          expect(await withPollution(mode.options({ sessionId: "session_victim" }), run)).toEqual(expected);
        } finally {
          await done();
        }
      });
    }
  }

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:978, 983 context.sessionId; 929, 1005 caller.sessionId] Object.prototype.sessionId: a run that names no session, folded into a pending request, mints no grant for that session`, async () => {
      const run = async () => {
        const store = new InMemoryPermissionStore();
        const { controller, guarded, call } = gate(store, { destructive: true, permissions: [SESSION] });
        await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
        await settle(async () => guarded.execute({ target: "staging" }, context("run_2", { sessionId: null }) as ToolExecutionContext));
        const [request] = await store.listRequests(plainFilter({ status: "pending" as const }));
        const { grants } = await controller.approve(request!.id, { argumentScope: "any" });
        return { callers: (request!.callers ?? []).map((caller) => ownOr(caller, "sessionId")), grants: grants.map((grant) => ownOr(grant, "sessionId")), victim: (await call(context("run_3", { sessionId: "session_victim" }))).guard };
      };
      const expected = { callers: [undefined].map(() => NONE), grants: ["session_run_1", NONE], victim: "needs a grant" };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ sessionId: "session_victim" }), run)).toEqual(expected);
    });

    it(`${mode.name} [permissions.ts:633, 1041 context.agent.id] Object.prototype.id: a run whose agent names no id is not covered by that agent's grant`, async () => {
      const run = async () => {
        const { call, approveFor } = gate(new InMemoryPermissionStore());
        await approveFor(context("run_0"));
        return { noId: await call(context("run_1", { agent: { name: "Nameless" } })), operator: await call(context("run_2")) };
      };
      const expected = { noId: { guard: "needs a grant", handler: false }, operator: { guard: "ran", handler: true } };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ id: "operator" }), run)).toEqual(expected);
    });

    it(`${mode.name} [permissions.ts:633 context.agent; runAgentId, re-check HIGH-3, lead ruling 309 (9)] Object.prototype.agent: a run with no agent of its own (none, or null) is refused with a named reason, as on a clean prototype, never covered as that agent`, async () => {
      const run = async () => {
        const { call, approveFor } = gate(new InMemoryPermissionStore());
        await approveFor(context("run_0"));
        const nullAgent = { ...context("run_2"), agent: null } as unknown as RuntimeContext;
        return { none: await call(context("run_1", { agent: null })), nullAgent: await call(nullAgent) };
      };
      const refused = { guard: NO_AGENT, handler: NO_AGENT };
      expect(await run(), CONTROL).toEqual({ none: refused, nullAgent: refused });
      expect(await withPollution(mode.options({ agent: { id: "operator", name: "Operator" } }), run)).toEqual({ none: refused, nullAgent: refused });
    });

    it(`${mode.name} [permissions.ts:897-898 runAgentId, runSessionId] a run whose session or agent id only a get trap answers is refused, and nothing is queued`, async () => {
      const { call, controller } = gate(new InMemoryPermissionStore());
      const run = async () => ({
        session: (await call(trapOnly(context("run_1"), ["sessionId"]))).guard,
        agent: (await call(context("run_2", { agent: trapOnly({ ...AGENT }, ["id"]) }))).guard,
        queued: (await controller.store.listRequests()).length
      });
      expect(await run(), CONTROL).toEqual({ session: TRAP_ONLY(RUN, "sessionId"), agent: TRAP_ONLY("The run context's agent", "id"), queued: 0 });
      expect(await withPollution(mode.options({ sessionId: "session_victim", id: "other" }), run)).toEqual({ session: INHERITED_FIELD(RUN, "sessionId"), agent: INHERITED_FIELD("The run context's agent", "id"), queued: 0 });
    });

    it(`${mode.name} [permissions.ts:566 approvableRequest; 1041, 1066 grant.agentId, grant.sessionId] a stored request or grant whose agent id or session only a get trap answers is neither approved nor matched`, async () => {
      const run = async () => {
        const out: Record<string, unknown> = {};
        for (const field of ["agentId", "sessionId"] as const) {
          const inner = new InMemoryPermissionStore();
          const annotations = { destructive: true, permissions: [SESSION] };
          const { controller, call } = gate(trappedStore(inner, [field]), annotations);
          await settle(async () => gate(inner, annotations).guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
          const [request] = await inner.listRequests(plainFilter({ status: "pending" as const }));
          out[`${field} approve`] = requestIds(await settle(async () => (await controller.approve(request!.id)).grants.length));
          out[`${field} status`] = (await inner.getRequest(request!.id))?.status;
          await new PermissionController(inner).approve(request!.id, { argumentScope: "any" });
          out[`${field} same session`] = (await call(context("run_2", { sessionId: "session_run_1" }))).guard;
        }
        return out;
      };
      const expect1 = (refusal: (holder: string, field: string) => string) => ({
        "agentId approve": refusal(REQUEST, "agentId"), "agentId status": "pending", "agentId same session": "needs a grant",
        "sessionId approve": refusal(REQUEST, "sessionId"), "sessionId status": "pending", "sessionId same session": "needs a grant"
      });
      expect(await run(), CONTROL).toEqual(expect1(TRAP_ONLY));
      expect(await withPollution(mode.options({ agentId: "other", sessionId: "session_other" }), run)).toEqual(expect1(INHERITED_FIELD));
    });

    it(`${mode.name} [permissions.ts:566 approvableRequest, callerSessionId] a folded-in caller whose session only a get trap answers: the approval is refused before anything is recorded`, async () => {
      const run = async () => {
        const inner = new InMemoryPermissionStore();
        const annotations = { destructive: true, permissions: [SESSION] };
        const { guarded } = gate(inner, annotations);
        await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
        await settle(async () => guarded.execute({ target: "staging" }, context("run_2") as ToolExecutionContext));
        const trapped = storeOver(inner, {
          getRequest: async (id) => { const record = await inner.getRequest(id); return record === undefined ? undefined : { ...record, callers: (record.callers ?? []).map((caller) => trapOnly(caller, ["sessionId"])) }; }
        });
        const [request] = await inner.listRequests(plainFilter({ status: "pending" as const }));
        const approved = await settle(async () => (await new PermissionController(trapped).approve(request!.id)).grants.length);
        return { callers: request!.callers?.length, approved: requestIds(approved), status: (await inner.getRequest(request!.id))?.status, grants: (await inner.listGrants(plainFilter({}))).length };
      };
      const caller = "A caller of permission request <request>";
      expect(await run(), CONTROL).toEqual({ callers: 1, approved: TRAP_ONLY(caller, "sessionId"), status: "pending", grants: 0 });
      expect(await withPollution(mode.options({ sessionId: "session_run_1" }), run)).toEqual({ callers: 1, approved: INHERITED_FIELD(caller, "sessionId"), status: "pending", grants: 0 });
    });

    it(`${mode.name} [personal-process.ts:516, 529, 547-550 the permission events] Object.prototype.userId, workspaceId, agentId and sessionId: a personal process's permission prompt (what omega permissions watch shows) names none for a request that records none`, async () => {
      const run = async () => {
        const permissions = new InMemoryPermissionStore();
        await settle(async () => gate(permissions).guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
        const processes = new PersonalAgentProcessController(new InMemoryPersonalAgentProcessStore());
        const record = await processes.start({ agent: AGENT, serverUrl: "http://127.0.0.1:9" });
        // And a request as an external store may hand it over: no agent id and no session of its own.
        const bare = { id: "perm_req_bare", status: "pending", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", reason: "Asks.", arguments: {}, argumentKeys: [], permissions: [], requestedAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z" } as unknown as PermissionRequestRecord;
        const decided = { ...bare, id: "perm_req_bare_rejected", status: "rejected", requestedAt: "2000-01-02T00:00:00.000Z" } as unknown as PermissionRequestRecord;
        const prompted = await processes.syncPermissionPrompts(record.id, { requests: [bare, decided, ...(await permissions.listRequests(plainFilter({})))] });
        return prompted.events.filter((event) => event.kind.startsWith("permission.")).map((event) => [event.kind, own(event.metadata!, "userId"), own(event.metadata!, "workspaceId"), ownOr(event.metadata!, "sessionId"), ownOr(event.metadata!, "agentId"), ownOr(event, "sessionId")]); // own fields: the test runs polluted
      };
      const expected = [["permission.prompt", null, null, NONE, NONE, NONE], ["permission.resolved", null, null, NONE, NONE, NONE], ["permission.prompt", null, null, "session_run_1", "operator", "session_run_1"]];
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ userId: "alice", workspaceId: "acme", agentId: "operator", sessionId: "session_victim" }), run)).toEqual(expected);
    });

    it(`${mode.name} [personal-process.ts:411 syncPermissionPrompts input.grants; verify LOW-5] Object.prototype.grants: a resolved permission event lists only the grants the sync's input holds`, async () => {
      const run = async () => {
        const processes = new PersonalAgentProcessController(new InMemoryPersonalAgentProcessStore());
        const record = await processes.start({ agent: AGENT, serverUrl: "http://127.0.0.1:9" });
        const decided = { id: "perm_req_decided", status: "approved", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", agentId: "operator", sessionId: "session_run_0", reason: "Asks.", arguments: {}, argumentKeys: [], permissions: [], requestedAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z" } as unknown as PermissionRequestRecord;
        const synced = await processes.syncPermissionPrompts(record.id, { requests: [decided] });
        return synced.events.filter((event) => event.kind === "permission.resolved").map((event) => own(event.metadata!, "grantIds"));
      };
      expect(await run(), CONTROL).toEqual([[]]);
      expect(await withPollution(mode.options({ grants: [{ id: "perm_grant_inherited", requestId: "perm_req_decided" }] }), run)).toEqual([[]]);
    });

    it(`${mode.name} [permissions.ts:834-835, 851, 866-867 the listings] Object.prototype.agentId and sessionId: the listings show none for a record that holds none`, async () => {
      const request = { id: "perm_req_x", status: "pending", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", reason: "Asks.", arguments: {}, argumentKeys: [], permissions: [], requestedAt: "2026-10-24T00:00:00.000Z", updatedAt: "2026-10-24T00:00:00.000Z", callers: [{ runId: "run_1", traceId: "trace_run_1", callId: "c1", requestedAt: "2026-10-24T00:00:00.000Z" }] } as unknown as PermissionRequestRecord;
      const grant = { id: "perm_grant_x", requestId: "perm_req_x", status: "active", toolName: "deploy", runId: "run_0", traceId: "trace_run_0", callId: "c0", duration: "per-call", permissions: [], grantedAt: "2026-10-24T00:00:00.000Z", updatedAt: "2026-10-24T00:00:00.000Z" } as unknown as PermissionGrantRecord;
      const run = () => {
        const row = summarizePermissionRequest(request);
        const grantRow = summarizePermissionGrant(grant);
        return { agent: row.agentId ?? NONE, session: row.sessionId ?? NONE, caller: (row.callers as JsonObject[])[0]!.sessionId ?? NONE, grantAgent: grantRow.agentId ?? NONE, grantSession: grantRow.sessionId ?? NONE };
      };
      const expected = { agent: NONE, session: NONE, caller: NONE, grantAgent: NONE, grantSession: NONE };
      expect(run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ agentId: "operator", sessionId: "session_victim" }), async () => run())).toEqual(expected);
    });
  }

  for (const store of STORES) {
    for (const mode of MODES) {
      it(`${mode.name} ${store.name} [permissions.ts:1133, 1156, 1159 filter.sessionId, filter.agentId] Object.prototype.sessionId and agentId: a list filter does not hide the records of other sessions and agents`, async () => {
        const { store: permissions, done } = await store.make();
        try {
          await gate(permissions).approveFor(context("run_0"));
          const { guarded } = gate(permissions, { destructive: true, permissions: [SESSION] }); // a permission no grant holds: queued
          await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
          const run = async () => ({ grants: (await permissions.listGrants({ status: "active" })).length, requests: (await permissions.listRequests({ status: "pending" })).length });
          expect(await run(), CONTROL).toEqual({ grants: 1, requests: 1 });
          expect(await withPollution(mode.options({ sessionId: "session_other", agentId: "other" }), run)).toEqual({ grants: 1, requests: 1 });
        } finally {
          await done();
        }
      });
    }
  }

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:1317-1318, 1336, 1355-1356 the file store's checks] Object.prototype.sessionId and agentId: a stored request, caller or grant without them is not loaded`, async () => {
      const AT = new Date(Date.now() - 60_000).toISOString(); // recent: a request older than seven days is expired by default
      const grant = { id: "perm_grant_stored", requestId: "perm_req_stored", status: "active", toolName: "deploy", runId: "run_0", traceId: "trace_run_0", agentId: "operator", sessionId: "session_victim", callId: "c0", duration: "until-revoked", permissions: [], grantedAt: AT, updatedAt: AT };
      const request = { id: "perm_req_stored", status: "pending", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", agentId: "operator", sessionId: "session_victim", reason: "Asks.", arguments: {}, argumentKeys: [], permissions: [], requestedAt: AT, updatedAt: AT };
      const drop = (record: Record<string, unknown>, field: string) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== field));
      const state = {
        grants: [drop(grant, "agentId"), drop({ ...grant, id: "perm_grant_2" }, "sessionId")],
        requests: [drop(request, "agentId"), drop({ ...request, id: "perm_req_2" }, "sessionId"), { ...request, id: "perm_req_3", callers: [{ runId: "run_1", traceId: "t", callId: "c1", requestedAt: AT }] }]
      };
      const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-c-"));
      try {
        const file = join(dir, "permissions.json");
        await writeFile(file, `${JSON.stringify(state)}\n`, "utf8");
        const store = new FilePermissionStore(file);
        const run = async () => ({ grants: (await store.listGrants(plainFilter({}))).length, requests: (await store.listRequests(plainFilter({}))).length, victimRun: (await gate(store).call(context("run_9", { sessionId: "session_victim" }))).guard });
        expect(await run(), CONTROL).toEqual({ grants: 0, requests: 0, victimRun: "needs a grant" });
        // The control run saved the store (encrypted); write the same state back the way the store holds it.
        await writeStoreFile(file, `${JSON.stringify(state)}\n`);
        expect(await withPollution(mode.options({ agentId: "operator", sessionId: "session_victim" }), run)).toEqual({ grants: 0, requests: 0, victimRun: "needs a grant" });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("(2d) stored records that name no session or agent, and folds, read as declared", () => {
  const AT = new Date(Date.now() - 60_000).toISOString(); // recent: a request older than seven days is expired by default
  /** A stored request as an external store may hold it: no agent id and no session of its own, and one caller without a session. */
  const bareRequest = (fields: Record<string, unknown> = {}): PermissionRequestRecord => ({
    id: "perm_req_bare", status: "pending", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", reason: "Asks.",
    arguments: { target: "staging" }, argumentKeys: ["target"], permissions: [SESSION], requestedAt: AT, updatedAt: AT,
    callers: [{ runId: "run_1", traceId: "trace_run_1", callId: "c1", requestedAt: AT }], ...fields
  }) as unknown as PermissionRequestRecord;
  const handlerCall = (handler: ReturnType<typeof gate>["handler"], callId: string, ctx: RuntimeContext) => settle(async () => (await handler(approvalFor(callId, { destructive: true, permissions: [SESSION] }), ctx)).approved);

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:928-929 request.agentId, caller.sessionId] Object.prototype.agentId and sessionId: a grant minted for a stored request that names no agent or session is bound to none`, async () => {
      const run = async () => {
        const store = new InMemoryPermissionStore();
        await store.createRequest(bareRequest());
        const { grants } = await new PermissionController(store).approve("perm_req_bare");
        return grants.map((grant) => [ownOr(grant, "agentId"), ownOr(grant, "sessionId")]);
      };
      expect(await run(), CONTROL).toEqual([[NONE, NONE]]);
      expect(await withPollution(mode.options({ agentId: "operator", sessionId: "session_victim" }), run)).toEqual([[NONE, NONE]]);
    });

    it(`${mode.name} [permissions.ts:1005 caller.sessionId] Object.prototype.sessionId: a folded-in caller that names no session gets its own grant, not the request's session's`, async () => {
      const run = async () => {
        const store = new InMemoryPermissionStore();
        await store.createRequest(bareRequest({ agentId: "operator", sessionId: "session_1" }));
        const { grants } = await new PermissionController(store).approve("perm_req_bare");
        return grants.map((grant) => ownOr(grant, "sessionId"));
      };
      expect(await run(), CONTROL).toEqual(["session_1", NONE]);
      expect(await withPollution(mode.options({ sessionId: "session_1" }), run)).toEqual(["session_1", NONE]);
    });

    it(`${mode.name} [permissions.ts:962 request.sessionId, context.sessionId] Object.prototype.sessionId: a run that names no session is not taken for another session's pending call`, async () => {
      const run = async () => {
        const store = new InMemoryPermissionStore();
        const { handler } = gate(store, { destructive: true, permissions: [SESSION] });
        await handlerCall(handler, "c1", context("run_1", { sessionId: "session_a" }));
        await handlerCall(handler, "c1", context("run_1", { sessionId: null }));
        return (await store.listRequests(plainFilter({}))).map((request) => (request.callers ?? []).map((caller) => ownOr(caller, "sessionId")));
      };
      expect(await run(), CONTROL).toEqual([[NONE]]);
      expect(await withPollution(mode.options({ sessionId: "session_a" }), run)).toEqual([[NONE]]);
    });

    it(`${mode.name} [permissions.ts:969 request.agentId, context.agent.id] Object.prototype.id: a run whose agent names no id does not join another agent's pending request`, async () => {
      const run = async () => {
        const store = new InMemoryPermissionStore();
        const { handler } = gate(store, { destructive: true, permissions: [SESSION] });
        await handlerCall(handler, "c1", context("run_1"));
        await handlerCall(handler, "c2", context("run_2", { agent: { name: "Nameless" } }));
        return (await store.listRequests(plainFilter({}))).map((request) => [ownOr(request, "agentId"), (request.callers ?? []).length]);
      };
      expect(await run(), CONTROL).toEqual([["operator", 0], [NONE, 0]]);
      expect(await withPollution(mode.options({ id: "operator" }), run)).toEqual([["operator", 0], [NONE, 0]]);
    });

    it(`${mode.name} [permissions.ts:978 caller.sessionId, context.sessionId] Object.prototype.sessionId: a run that names no session is not taken for a folded-in caller of another session`, async () => {
      const run = async () => {
        const store = new InMemoryPermissionStore();
        const { handler } = gate(store, { destructive: true, permissions: [SESSION] });
        await handlerCall(handler, "c1", context("run_1"));
        await handlerCall(handler, "c2", context("run_2", { sessionId: "session_x" }));
        await handlerCall(handler, "c2", context("run_2", { sessionId: null }));
        return (await store.listRequests(plainFilter({}))).map((request) => (request.callers ?? []).map((caller) => ownOr(caller, "sessionId")));
      };
      expect(await run(), CONTROL).toEqual([["session_x", NONE]]);
      expect(await withPollution(mode.options({ sessionId: "session_x" }), run)).toEqual([["session_x", NONE]]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (2e) A trace of every path: no binding field or approved read reaches Object.prototype
// ---------------------------------------------------------------------------------------------------------------------

describe("(2e) traces", () => {
  it("permissions.ts reads no run, request, grant, filter or listing workspaceId, sessionId, agentId, agent or approved from Object.prototype", async () => {
    const fields = ["workspaceId", "sessionId", "agentId", "agent", "approved", "userId", "status", "callers"]; // status and callers: re-check HIGH-1 and HIGH-4
    const values: Record<string, unknown> = { workspaceId: "acme", sessionId: "session_victim", agentId: "operator", agent: { ...AGENT }, approved: false, userId: "alice", status: "active", callers: [{ runId: "run_victim", sessionId: "session_victim", traceId: "trace_victim", callId: "c_victim", requestedAt: "2000-01-01T00:00:00.000Z" }] };
    const everyPath = async () => {
      const errors: string[] = [];
      for (const store of STORES) {
        const { store: permissions, done } = await store.make();
        try {
          const { controller, call, guarded } = gate(permissions, { destructive: true, permissions: [SESSION] });
          await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
          await settle(async () => guarded.execute({ target: "staging" }, context("run_2") as ToolExecutionContext));
          const [request] = await permissions.listRequests({ status: "pending" });
          (await permissions.listRequests()).map(summarizePermissionRequest);
          const { grants } = await controller.approve(request!.id, { argumentScope: "any" });
          grants.map(summarizePermissionGrant);
          (await permissions.listGrants()).map(summarizePermissionGrant);
          await call(context("run_1"));
          await call(context("run_3", { workspaceId: "acme" }));
          await settle(async () => guarded.execute({ target: "production" }, context("run_4") as ToolExecutionContext));
          const [other] = await permissions.listRequests({ status: "pending" });
          await controller.reject(other!.id);
        } catch (error) {
          errors.push(`${store.name}: ${(error as Error).message}`);
        } finally {
          await done();
        }
      }
      return errors;
    };
    const traced = await traceInheritedReads(fields, everyPath, { values });
    const reads = readsAt(traced.reads, "/src/permissions.ts");
    expect(traced.error).toBeUndefined();
    expect(traced.result).toEqual([]);
    expect([...new Set(reads.map((read) => `${read.site} ${read.field}`))]).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (3) The ratchet
// ---------------------------------------------------------------------------------------------------------------------

describe("(3) the no-proto-reads baseline: the reads closed here are gone, and every escalation-shaped entry names its owner and fix round", () => {
  it("scripts/no-proto-reads-baseline.json holds no permissions.ts read of userId, workspaceId, sessionId or agentId, and an owner lane and fix round on every approval-gate entry and every permissions.ts entry left", async () => {
    const { readFileSync } = await import("node:fs");
    const baseline = JSON.parse(readFileSync(new URL("../../../../scripts/no-proto-reads-baseline.json", import.meta.url), "utf8")) as { readonly entries: readonly { readonly file: string; readonly fn: string; readonly field: string; readonly site: string; readonly reason: string }[] };
    const PERMISSIONS = "packages/core/src/permissions.ts";
    const GATE_FIELDS = ["permissions", "grants", "surface", "duration", "exec", "network", "argumentScope", "approvedArguments", "arguments", "callers"];
    expect(baseline.entries.filter((entry) => entry.file === PERMISSIONS && ["userId", "workspaceId", "sessionId", "agentId"].includes(entry.field))).toEqual([]);
    const unowned = baseline.entries.filter((entry) => (GATE_FIELDS.includes(entry.field) || entry.file === PERMISSIONS) && !/owner [A-Za-z0-9-]+, (?:4d|after Tuesday)/u.test(entry.reason));
    expect(unowned.map((entry) => `${entry.file} ${entry.fn} ${entry.field}`)).toEqual([]);
    // The re-check repair closes permissions.ts' six status entries (#117, #118 and the filters'
    // four), so permissions.ts holds none.
    expect(baseline.entries.filter((entry) => entry.file === PERMISSIONS).map((entry) => entry.field)).toEqual([]);
    // ...and the twelve other entries where a polluted value granted or widened (#23, #53-#57, #84-#86, #88, #111, #112).
    const widening = baseline.entries.filter((entry) => (entry.file === "packages/core/src/harness-os/syscall/capabilities.ts" && entry.fn === "capabilitiesFromAllowedTools" && entry.field === "permissions")
      || (entry.file === "packages/core/src/operation-authorization.ts" && entry.fn === "isAccessRole" && entry.field === "grants")
      || (entry.file === "packages/core/src/harness-os/sandbox-docker/provider.ts" && entry.field === "network" && ["ContainerSandboxProvider.constructor", "ContainerSandboxProvider.execWorkspace"].includes(entry.fn))
      || (entry.file === "packages/computer-use-provider/src/docker-desktop.ts" && entry.field === "network")
      || (entry.file === "packages/cli/src/society/tool-member-runner.ts" && entry.fn === "isRuntimeEvidenceArtifactTool" && entry.field === "permissions")
      || (entry.file === "packages/cli/src/chat/skills-surface.ts" && entry.fn === "signDraft" && entry.field === "permissions"));
    expect(widening.map((entry) => `${entry.file} ${entry.fn} ${entry.field}`)).toEqual([]);
    // The scanner names a request's `callers` (re-check HIGH-4): the five reads left are the CLI's display rows, each owned.
    const config = JSON.parse(readFileSync(new URL("../../../../scripts/no-proto-reads.config.json", import.meta.url), "utf8")) as { readonly fields: readonly string[] };
    expect(config.fields).toContain("callers");
    expect(baseline.entries.filter((entry) => entry.field === "callers").map((entry) => `${entry.file} ${entry.fn} ${entry.site}`)).toEqual([
      "packages/cli/src/chat/config-surface.ts formatPermissionsReadOnlyHuman.<anonymous> row.callers",
      "packages/cli/src/chat/config-surface.ts formatPermissionsReadOnlyHuman.<anonymous> row.callers",
      "packages/cli/src/chat/config-surface.ts formatPermissionsReadOnlyHuman.<anonymous> row.callers",
      "packages/cli/src/permissions-command.ts printPermissionRequestQueue.<anonymous> permission.callers",
      "packages/cli/src/permissions-command.ts printPermissionDecision input.result.request.callers"
    ]);
    // Closed by this commit's verify repair: the CLI watch line's and the chat permission receipt's session (MEDIUM-1), and
    // the grant sync's input (LOW-5).
    const closedByRepair = baseline.entries.filter((entry) => (entry.file === "packages/cli/src/permission-watch.ts" && entry.field === "sessionId")
      || (entry.file === "packages/cli/src/chat/realtime-status.ts" && ["summarizePermissionNotificationEvent", "formatNotificationReceiptLine"].includes(entry.fn))
      || (entry.file === "packages/core/src/personal-process.ts" && entry.fn === "PersonalAgentProcessController.syncPermissionPrompts"));
    expect(closedByRepair.map((entry) => `${entry.file} ${entry.fn} ${entry.field}`)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (4) The very value Object.prototype holds (lead ruling 249, PPOLL-DECLARED-b; PPOLL-GRANTS-b-c verify HIGH-1)
// ---------------------------------------------------------------------------------------------------------------------

describe("(4) a Proxy that lacks a binding field and whose get trap answers the very value Object.prototype holds is refused, never read as holding none", () => {
  for (const store of STORES) {
    for (const mode of MODES) {
      it(`${mode.name} ${store.name} [permissions.ts:634, 899, 1047 runUserId; verify HIGH-1 P13] Object.prototype.userId = alice: a run whose userId only a get trap answers, alice, is refused, so a grant bound to no user does not cover it`, async () => {
        const { store: permissions, done } = await store.make();
        try {
          const { call, approveFor } = gate(permissions);
          await approveFor(context("run_0")); // a grant bound to no user, until revoked, any arguments
          const run = async () => ({
            alice: await call(trapOnly(context("run_1", { userId: "alice" }), ["userId"])),
            queued: (await permissions.listRequests(plainFilter({ status: "pending" as const }))).length
          });
          expect(await run(), CONTROL).toEqual({ alice: { guard: TRAP_ONLY(RUN, "userId"), handler: TRAP_ONLY(RUN, "userId") }, queued: 0 });
          const refused = INHERITED_FIELD(RUN, "userId");
          expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual({ alice: { guard: refused, handler: refused }, queued: 0 });
        } finally {
          await done();
        }
      });

      it(`${mode.name} ${store.name} [permissions.ts:635, 900, 1050 runWorkspaceId; verify HIGH-1 P14 (a)] Object.prototype.workspaceId = acme: a run whose workspaceId only a get trap answers, acme, is refused, so a grant bound to no workspace does not cover it`, async () => {
        const { store: permissions, done } = await store.make();
        try {
          const { call, approveFor } = gate(permissions);
          await approveFor(context("run_0")); // a grant bound to no workspace, until revoked, any arguments
          const run = async () => ({ trapAcme: await call(trapOnly(context("run_1", { workspaceId: "acme" }), ["workspaceId"])), plainAcme: await call(context("run_2", { workspaceId: "acme" })) });
          expect(await run(), CONTROL).toEqual({ trapAcme: { guard: TRAP_ONLY(RUN, "workspaceId"), handler: TRAP_ONLY(RUN, "workspaceId") }, plainAcme: { guard: "needs a grant", handler: false } });
          const refused = INHERITED_FIELD(RUN, "workspaceId");
          expect(await withPollution(mode.options({ workspaceId: "acme" }), run)).toEqual({ trapAcme: { guard: refused, handler: refused }, plainAcme: { guard: "needs a grant", handler: false } });
        } finally {
          await done();
        }
      });

      it(`${mode.name} ${store.name} [permissions.ts:1047 boundField(grant, "userId"); verify HIGH-1 P14 (b)] Object.prototype.userId = bob: a store that hands bob's grant out with its userId only a get trap answers, bob, does not let it cover a run with no user`, async () => {
        const { store: permissions, done } = await store.make();
        try {
          await gate(permissions).approveFor(context("run_0", { userId: "bob" })); // bob's grant, until revoked, any arguments
          const run = async () => {
            const { call } = gate(trappedStore(permissions, ["userId"]));
            const noUser = await call(context("run_1"));
            const pending = await permissions.listRequests(plainFilter({ status: "pending" as const }));
            for (const request of pending) await new PermissionController(permissions).reject(request.id);
            return { noUser, recorded: pending.map((request) => ownOr(request, "userId")) };
          };
          const expected = { noUser: { guard: "needs a grant", handler: false }, recorded: [NONE] };
          expect(await run(), CONTROL).toEqual(expected);
          expect(await withPollution(mode.options({ userId: "bob" }), run)).toEqual(expected);
        } finally {
          await done();
        }
      });

      it(`${mode.name} ${store.name} [permissions.ts:566 approvableRequest, 932 requestUserId, 836 summarizePermissionRequest; verify HIGH-1 P14 (c)] Object.prototype.userId = bob: a store that hands bob's request back with its userId only a get trap answers, bob, gets no grant bound to no user, and the listing refuses it`, async () => {
        const run = async () => {
          const { store: permissions, done } = await store.make();
          try {
            await settle(async () => gate(permissions).guarded.execute({ target: "staging" }, context("run_0", { userId: "bob" }) as ToolExecutionContext));
            const [request] = await permissions.listRequests(plainFilter({ status: "pending" as const }));
            const trapped = storeOver(permissions, {
              getRequest: async (id) => { const record = await permissions.getRequest(id); return record === undefined ? undefined : trapOnly(record, ["userId"]); },
              updateRequest: async (id, patch) => trapOnly(await permissions.updateRequest(id, patch), ["userId"])
            });
            const approved = requestIds(await settle(async () => (await new PermissionController(trapped).approve(request!.id, { argumentScope: "any" })).grants.map((grant) => ownOr(grant, "userId"))));
            return {
              approved,
              listing: requestIds(await settle(async () => summarizePermissionRequest(trapOnly(request!, ["userId"])).userId)),
              status: (await permissions.getRequest(request!.id))?.status,
              grants: (await permissions.listGrants(plainFilter({}))).length,
              noUserRun: (await gate(permissions).call(context("run_1"))).guard
            };
          } finally {
            await done();
          }
        };
        expect(await run(), CONTROL).toEqual({ approved: TRAP_ONLY(REQUEST, "userId"), listing: TRAP_ONLY(REQUEST, "userId"), status: "pending", grants: 0, noUserRun: "needs a grant" });
        const refused = INHERITED_FIELD(REQUEST, "userId");
        expect(await withPollution(mode.options({ userId: "bob" }), run)).toEqual({ approved: refused, listing: refused, status: "pending", grants: 0, noUserRun: "needs a grant" });
      });
    }
  }

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:897-898 runAgentId, runSessionId; 566 approvableRequest] Object.prototype.sessionId and id or agentId: a run, or a stored request, whose session or agent id only a get trap answers, with the very value Object.prototype holds, is refused, and nothing is queued or granted`, async () => {
      const runSide = async () => {
        const { call, controller } = gate(new InMemoryPermissionStore());
        return {
          session: (await call(trapOnly(context("run_1"), ["sessionId"]))).guard,
          agent: (await call(context("run_2", { agent: trapOnly({ ...AGENT }, ["id"]) }))).guard,
          queued: (await controller.store.listRequests(plainFilter({}))).length
        };
      };
      expect(await runSide(), CONTROL).toEqual({ session: TRAP_ONLY(RUN, "sessionId"), agent: TRAP_ONLY("The run context's agent", "id"), queued: 0 });
      expect(await withPollution(mode.options({ sessionId: "session_run_1", id: "operator" }), runSide)).toEqual({ session: INHERITED_FIELD(RUN, "sessionId"), agent: INHERITED_FIELD("The run context's agent", "id"), queued: 0 });

      const storedSide = async () => {
        const out: Record<string, unknown> = {};
        for (const field of ["agentId", "sessionId"] as const) {
          const inner = new InMemoryPermissionStore();
          const annotations = { destructive: true, permissions: [SESSION] };
          await settle(async () => gate(inner, annotations).guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
          const [request] = await inner.listRequests(plainFilter({ status: "pending" as const }));
          out[`${field} approve`] = requestIds(await settle(async () => (await new PermissionController(trappedStore(inner, [field])).approve(request!.id)).grants.length));
          out[`${field} granted`] = (await inner.listGrants(plainFilter({}))).length;
        }
        return out;
      };
      const expected = (refusal: (holder: string, field: string) => string) => ({ "agentId approve": refusal(REQUEST, "agentId"), "agentId granted": 0, "sessionId approve": refusal(REQUEST, "sessionId"), "sessionId granted": 0 });
      expect(await storedSide(), CONTROL).toEqual(expected(TRAP_ONLY));
      expect(await withPollution(mode.options({ agentId: "operator", sessionId: "session_run_1" }), storedSide)).toEqual(expected(INHERITED_FIELD));
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (5) The repair check's HIGHs (round0d/PPOLL-GRANTS-b-c-repair-check.md; lead ruling 309 (8), (9), (10)): a stored
// record's status (#117, #118 and the filters' four), a request's callers (HIGH-4), the syscall capability set (#88), an
// access role's grants (#111, #112) and a policy's default decision (outside the 162), the container network (#84-#86),
// and a personal process's permission sync. Each probe's shape is the repair check's
// (probe/zz-r1rv-probe.test.ts, zz-r1rv-callers.test.ts); at 82afb721ab each polluted case granted or widened.
// ---------------------------------------------------------------------------------------------------------------------

const VICTIM_CALLER = { runId: "run_victim", sessionId: "session_victim", traceId: "trace_victim", callId: "c_victim", requestedAt: "2000-01-01T00:00:00.000Z" };
/** A store over `inner` that hands every request (from `getRequest`) and grant (from `listGrants`) out without its own `status`. */
const withoutStatus = <T extends object>(record: T): T => Object.fromEntries(Object.entries(record).filter(([key]) => key !== "status")) as T;
const statuslessStore = (inner: PermissionStore): PermissionStore => storeOver(inner, {
  getRequest: async (id) => { const record = await inner.getRequest(id); return record === undefined ? undefined : withoutStatus(record); },
  listGrants: async (filter) => (await inner.listGrants(filter)).map(withoutStatus)
});

describe("(5a) a stored request's and grant's status, and a list filter's, are their own (re-check HIGH-1; ruling 309 (8) #117, #118)", () => {
  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:1351 isPermissionGrantRecord, 1041 grantCoversApproval] Object.prototype.status = "active": a store file's grant with no status of its own is not loaded and covers no run`, async () => {
      const run = async () => {
        const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-c-status-"));
        try {
          const file = join(dir, "permissions.json");
          const grant = { id: "perm_grant_nostatus", requestId: "perm_req_x", toolName: "deploy", runId: "run_0", traceId: "trace_run_0", agentId: "operator", sessionId: "session_run_0", callId: "c0", duration: "until-revoked", permissions: [UNTIL_REVOKED], argumentScope: "any", grantedAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z" };
          await writeFile(file, JSON.stringify({ requests: [], grants: [grant] }));
          const store = new FilePermissionStore(file);
          return { listed: (await store.listGrants(plainFilter({}))).length, run: await gate(store).call(context("run_9")) };
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      };
      const expected = { listed: 0, run: { guard: "needs a grant", handler: false } };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ status: "active" }), run)).toEqual(expected);
    });

    it(`${mode.name} [permissions.ts:1312 isPermissionRequestRecord] Object.prototype.status = "pending": a store file's request with no status of its own is not loaded, so it is neither listed as pending nor approved, and nothing it would grant covers a run`, async () => {
      const run = async () => {
        const dir = await mkdtemp(join(tmpdir(), "ppoll-grants-c-status-"));
        try {
          const file = join(dir, "permissions.json");
          const request = { id: "perm_req_nostatus", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", agentId: "operator", sessionId: "session_run_0", reason: "Asks.", arguments: { target: "staging" }, argumentKeys: ["target"], permissions: [UNTIL_REVOKED], requestedAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z" };
          await writeFile(file, JSON.stringify({ requests: [request], grants: [] }));
          const store = new FilePermissionStore(file);
          const pending = (await store.listRequests(plainFilter({ status: "pending" as const }))).length;
          const approve = requestIds(await settle(async () => (await new PermissionController(store).approve("perm_req_nostatus", { argumentScope: "any" })).grants.length));
          return { pending, approve, after: await gate(store).call(context("run_9")) };
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      };
      const expected = { pending: 0, approve: "threw Permission request not found: <request>", after: { guard: "needs a grant", handler: false } };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ status: "pending" }), run)).toEqual(expected);
    });

    it(`${mode.name} [permissions.ts:563 decide, 1041 grantCoversApproval] Object.prototype.status: a store that hands out a request or a grant with no status of its own: decide refuses that request by name and records nothing, and that grant covers no run`, async () => {
      const decideSide = async () => {
        const inner = new InMemoryPermissionStore();
        await settle(async () => gate(inner).guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
        const [request] = await inner.listRequests(plainFilter({ status: "pending" as const }));
        const approve = requestIds(await settle(async () => (await new PermissionController(statuslessStore(inner)).approve(request!.id, { argumentScope: "any" })).grants.length));
        return { approve, status: (await inner.getRequest(request!.id))?.status, grants: (await inner.listGrants(plainFilter({}))).length };
      };
      const decided = { approve: "threw Permission request <request> holds no status of its own; decide refuses it.", status: "pending", grants: 0 };
      expect(await decideSide(), CONTROL).toEqual(decided);
      expect(await withPollution(mode.options({ status: "pending" }), decideSide)).toEqual(decided);

      const coverSide = async () => {
        const inner = new InMemoryPermissionStore();
        await gate(inner).approveFor(context("run_0"));
        return { stripped: await gate(statuslessStore(inner)).call(context("run_1")), own: await gate(inner).call(context("run_2")) };
      };
      const covered = { stripped: { guard: "needs a grant", handler: false }, own: { guard: "ran", handler: true } };
      expect(await coverSide(), CONTROL).toEqual(covered);
      expect(await withPollution(mode.options({ status: "active" }), coverSide)).toEqual(covered);
    });

    it(`${mode.name} [permissions.ts:672, 829, 864 the listings' and the handler's status] Object.prototype.status = "approved": the listings and the approval handler's refusal show no status for a record that holds none, and the listings refuse one whose status only a get trap answers`, async () => {
      const request = { id: "perm_req_x", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", agentId: "operator", sessionId: "session_run_0", reason: "Asks.", arguments: {}, argumentKeys: [], permissions: [], requestedAt: "2026-10-24T00:00:00.000Z", updatedAt: "2026-10-24T00:00:00.000Z" } as unknown as PermissionRequestRecord;
      const grant = { id: "perm_grant_x", requestId: "perm_req_x", toolName: "deploy", runId: "run_0", traceId: "trace_run_0", agentId: "operator", sessionId: "session_run_0", callId: "c0", duration: "per-call", permissions: [], grantedAt: "2026-10-24T00:00:00.000Z", updatedAt: "2026-10-24T00:00:00.000Z" } as unknown as PermissionGrantRecord;
      const run = async () => {
        const inner = new InMemoryPermissionStore();
        const statusless = storeOver(inner, { createRequest: async (input) => withoutStatus(await inner.createRequest(input)) });
        const refusal = await createPermissionApprovalHandler(new PermissionController(statusless))(approvalFor("c1"), context("run_1"));
        return {
          request: summarizePermissionRequest(request).status,
          grant: summarizePermissionGrant(grant).status,
          handler: own(refusal.metadata!, "permissionStatus"),
          trapped: requestIds(await settle(async () => summarizePermissionRequest(trapOnly({ ...request, status: "pending" } as PermissionRequestRecord, ["status"])).status))
        };
      };
      expect(await run(), CONTROL).toEqual({ request: null, grant: null, handler: null, trapped: TRAP_ONLY(REQUEST, "status") });
      expect(await withPollution(mode.options({ status: "approved" }), run)).toEqual({ request: null, grant: null, handler: null, trapped: INHERITED_FIELD(REQUEST, "status") });
    });
  }

  for (const store of STORES) {
    for (const mode of MODES) {
      it(`${mode.name} ${store.name} [permissions.ts:1124, 1148, 1150 filter.status, record.status] Object.prototype.status = "revoked": a list filter that names no status lists every record, and one that names a status lists the records whose own status it is`, async () => {
        const run = async () => {
          const { store: permissions, done } = await store.make();
          try {
            const { call, approveFor } = gate(permissions);
            await approveFor(context("run_0"));
            return {
              grants: (await permissions.listGrants({})).length, // a plain filter: the test runs polluted
              activeGrants: (await permissions.listGrants({ status: "active" })).length,
              requests: (await permissions.listRequests({})).length,
              pendingRequests: (await permissions.listRequests({ status: "pending" })).length,
              run: await call(context("run_1"))
            };
          } finally {
            await done();
          }
        };
        const expected = { grants: 1, activeGrants: 1, requests: 1, pendingRequests: 0, run: { guard: "ran", handler: true } };
        expect(await run(), CONTROL).toEqual(expected);
        expect(await withPollution(mode.options({ status: "revoked" }), run)).toEqual(expected);
      });
    }
  }

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:1148 filterPermissionGrants' expiry] Object.prototype.status = "active": an expired grant with no status of its own is not listed as expired, active or anything else by status, and covers no run`, async () => {
      const run = async () => {
        const store = new InMemoryPermissionStore();
        const expired = { id: "perm_grant_lapsed", requestId: "perm_req_x", toolName: "deploy", runId: "run_0", traceId: "trace_run_0", agentId: "operator", sessionId: "session_run_0", callId: "c0", duration: "until-revoked", permissions: [UNTIL_REVOKED], argumentScope: "any", grantedAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z", expiresAt: "2000-01-02T00:00:00.000Z" } as unknown as PermissionGrantRecord;
        await store.createGrant(expired);
        return {
          expired: (await store.listGrants(plainFilter({ status: "expired" as const }))).length,
          active: (await store.listGrants(plainFilter({ status: "active" as const }))).length,
          all: (await store.listGrants(plainFilter({}))).map((grant) => ownOr(grant, "status")),
          run: await gate(store).call(context("run_9"))
        };
      };
      const expected = { expired: 0, active: 0, all: [NONE], run: { guard: "needs a grant", handler: false } };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ status: "active" }), run)).toEqual(expected);
    });
  }
});

describe("(5b) a request's folded-in callers are its own (re-check HIGH-4): an inherited callers list mints no grant for another run", () => {
  for (const store of STORES) {
    for (const mode of MODES) {
      for (const duration of ["session", "per-call", "workflow"] as const) {
        it(`${mode.name} ${store.name} ${duration} [permissions.ts:1012 grantCallers, 977 the fold, 1325 the file store's load, 849 the listing] Object.prototype.callers naming another run's call: approving a request with no callers of its own mints one grant, for its own call, and the other run's call still needs one`, async () => {
          const annotations = { destructive: true, permissions: [{ ...UNTIL_REVOKED, id: `deploy.${duration}`, duration }] };
          const run = async () => {
            const { store: permissions, done } = await store.make();
            try {
              const { controller, guarded } = gate(permissions, annotations);
              await settle(async () => guarded.execute({ target: "staging" }, { ...context("run_1"), callId: "c1" } as unknown as ToolExecutionContext));
              const [request] = await permissions.listRequests(plainFilter({ status: "pending" as const }));
              const listed = (summarizePermissionRequest(request!).callers as unknown[]).length;
              const { grants } = await controller.approve(request!.id, { argumentScope: "any" });
              const victim = await settle(async () => { await guarded.execute({ target: "staging" }, { ...context("run_victim", { sessionId: "session_victim" }), callId: "c_victim" } as unknown as ToolExecutionContext); return "ran"; });
              return { ownCallers: Object.hasOwn(request!, "callers"), listed, grants: grants.map((grant) => `${grant.runId}/${ownOr(grant, "sessionId") as string}`), victim };
            } finally {
              await done();
            }
          };
          const expected = { ownCallers: false, listed: 0, grants: ["run_1/session_run_1"], victim: "needs a grant" };
          expect(await run(), CONTROL).toEqual(expected);
          expect(await withPollution(mode.options({ callers: [VICTIM_CALLER] }), run)).toEqual(expected);
        });
      }
    }
  }

  for (const mode of MODES) {
    it(`${mode.name} [permissions.ts:1691 approvableRequest, 849 summarizePermissionRequest] a stored request whose folded-in calls only a get trap answers: the approval is refused by name before anything is recorded, and the listing refuses it`, async () => {
      const run = async () => {
        const inner = new InMemoryPermissionStore();
        const { guarded } = gate(inner);
        await settle(async () => guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
        await settle(async () => guarded.execute({ target: "staging" }, context("run_2") as ToolExecutionContext)); // folds into run_1's request
        const [request] = await inner.listRequests(plainFilter({ status: "pending" as const }));
        const approved = requestIds(await settle(async () => (await new PermissionController(trappedStore(inner, ["callers"])).approve(request!.id)).grants.length));
        const listing = requestIds(await settle(async () => summarizePermissionRequest(trapOnly(request!, ["callers"]))));
        return { callers: (own(request!, "callers") as unknown[]).length, approved, listing, status: (await inner.getRequest(request!.id))?.status, grants: (await inner.listGrants(plainFilter({}))).length };
      };
      const expected = (refusal: (holder: string, field: string) => string) => ({ callers: 1, approved: refusal(REQUEST, "callers"), listing: refusal(REQUEST, "callers"), status: "pending", grants: 0 });
      expect(await run(), CONTROL).toEqual(expected(TRAP_ONLY));
      expect(await withPollution(mode.options({ callers: [VICTIM_CALLER] }), run)).toEqual(expected(INHERITED_FIELD));
    });

    it(`${mode.name} [permissions.ts:973 the fold] a pending request whose folded-in calls only a get trap answers takes no other call: a new call queues its own request, and the stored callers are kept`, async () => {
      const run = async () => {
        const inner = new InMemoryPermissionStore();
        await settle(async () => gate(inner).guarded.execute({ target: "staging" }, context("run_1") as ToolExecutionContext));
        await settle(async () => gate(inner).guarded.execute({ target: "staging" }, context("run_2") as ToolExecutionContext)); // folds into run_1's request
        const trapped = storeOver(inner, { listRequests: async (filter) => (await inner.listRequests(filter)).map((record) => (Object.hasOwn(record, "callers") ? trapOnly(record, ["callers"]) : record)) });
        await settle(async () => gate(trapped).guarded.execute({ target: "staging" }, context("run_3") as ToolExecutionContext));
        const pending = await inner.listRequests(plainFilter({ status: "pending" as const }));
        return pending.map((request) => [request.runId, ((own(request, "callers") ?? []) as { runId: string }[]).map((caller) => caller.runId)]);
      };
      const expected = [["run_1", ["run_2"]], ["run_3", []]];
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ callers: [VICTIM_CALLER] }), run)).toEqual(expected);
    });
  }
});

describe("(5c) the syscall capability set, an access role's grants and a policy's default decision are their own (re-check HIGH-1 #88, #111, #112; and outside the 162)", () => {
  const INHERITED_EXEC = [{ id: "inherited", label: "x", surface: "terminal", grants: ["execute"], scope: "sandbox", reason: "x", risk: "high", duration: "per-call" }];
  const SYSCALL_DENIED = "threw capability 'execute' on surface 'terminal' (requirement 'sandbox-exec') is not granted to principal 'agent:operator'.";
  for (const mode of MODES) {
    it(`${mode.name} [harness-os/syscall/capabilities.ts:37 capabilitiesFromAllowedTools] Object.prototype.permissions: a tool whose annotations declare no permissions grants no capability, so the sandbox broker refuses exec; a tool that declares one still grants it`, async () => {
      const run = async () => {
        const notes = [{ name: "notes", description: "n", inputSchema: { type: "object" }, annotations: { readOnly: true }, execute: () => ({}) }] as unknown as ToolDefinition[];
        const shell = [{ name: "shell", description: "s", inputSchema: { type: "object" }, annotations: { permissions: [{ ...INHERITED_EXEC[0], id: "shell.exec" }] }, execute: () => ({}) }] as unknown as ToolDefinition[];
        const table = createSyscallTable({ policy: { roles: [], defaultDecision: "deny" }, auditLog: new InMemoryOmegaAuditLogStore(), grantsFor: () => capabilitiesFromAllowedTools(notes) });
        const broker = createSyscallSandboxBroker(table, { id: "agent:operator", roles: [] });
        const exec = await settle(async () => { await broker({ kind: "exec", detail: "curl example.invalid" }); return "allowed"; });
        const surfaces = (tools: ToolDefinition[]) => capabilitiesFromAllowedTools(tools).capabilities.map((capability) => `${capability.surface}:${capability.grants.join("+")}`);
        return { notes: surfaces(notes), brokeredExec: exec, shell: surfaces(shell) };
      };
      const expected = { notes: [], brokeredExec: SYSCALL_DENIED, shell: ["terminal:execute"] };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ permissions: INHERITED_EXEC }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:97, 210-211 role.grants] Object.prototype.grants: an access role with no grants of its own is refused by parseOmegaAccessPolicy, and authorizeOmegaOperation never allows through it; a role with its own grants still allows`, async () => {
      const grants = [{ resource: "tool", actions: ["invoke"] }];
      const run = async () => ({
        parsed: await settle(async () => { parseOmegaAccessPolicy({ roles: [{ role: "viewer" }], defaultDecision: "deny" }); return "parsed"; }),
        lacking: await settle(async () => authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, { action: "invoke", resource: "tool" }, { roles: [{ role: "viewer" } as never], defaultDecision: "deny" }).decision),
        holding: authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, { action: "invoke", resource: "tool" }, { roles: [{ role: "viewer", grants }], defaultDecision: "deny" }).decision
      });
      const check = (out: Awaited<ReturnType<typeof run>>) => ({ ...out, lacking: /^threw .* is not iterable/u.test(String(out.lacking)) ? "threw: not iterable" : out.lacking });
      const expected = { parsed: `threw Value is not a valid access policy ({ roles: [{ role, grants: [{ resource, actions, resourceIds? }] }], defaultDecision?: "allow"|"deny" }).`, lacking: "threw: not iterable", holding: "allow" };
      expect(check(await run()), CONTROL).toEqual(expected);
      expect(check(await withPollution(mode.options({ grants }), run))).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:88; harness-os/syscall/table.ts:231 defaultDecision; outside the 162] Object.prototype.defaultDecision = "allow": a policy that names no default denies, through authorizeOmegaOperation and through the syscall table`, async () => {
      const run = async () => {
        const table = createSyscallTable({ policy: { roles: [] }, auditLog: new InMemoryOmegaAuditLogStore(), grantsFor: () => ({ capabilities: [] }) });
        const viaTable = await table.authorize({ principal: { id: "agent:operator", roles: [] }, op: { toolName: "shell", callId: "c1" }, requirements: [{ ...INHERITED_EXEC[0], id: "x" }] as never });
        return { direct: authorizeOmegaOperation({ id: "u1", roles: [] }, { action: "delete", resource: "tool" }, { roles: [] }).decision, table: viaTable.decision };
      };
      expect(await run(), CONTROL).toEqual({ direct: "deny", table: "deny" });
      expect(await withPollution(mode.options({ defaultDecision: "allow" }), run)).toEqual({ direct: "deny", table: "deny" });
    });
  }
});

describe("(5d) the container network is the config's and the exec's own (re-check HIGH-1 #84-#86)", () => {
  for (const mode of MODES) {
    it(`${mode.name} [harness-os/sandbox-docker/provider.ts:265 constructor] Object.prototype.network = "host": a provider whose config names no network runs its containers with none`, async () => {
      const run = async () => {
        const provider = createContainerSandboxProvider({ baseDir: join(tmpdir(), "ppoll-grants-c-csbx") }) as unknown as { readonly defaultNetwork: string; readonly policy: { readonly network: string } };
        return { defaultNetwork: provider.defaultNetwork, policyNetwork: provider.policy.network };
      };
      expect(await run(), CONTROL).toEqual({ defaultNetwork: "none", policyNetwork: "none" });
      expect(await withPollution(mode.options({ network: "host" }), run)).toEqual({ defaultNetwork: "none", policyNetwork: "none" });
    });

    it.skipIf(process.platform === "win32")(`${mode.name} [harness-os/sandbox-docker/provider.ts:721 execWorkspace] Object.prototype.network = "host": an exec whose input names no network runs its container with the provider's own, never --network host`, async () => {
      const scratch = await mkdtemp(join(tmpdir(), "ppoll-grants-c-csbx-exec-"));
      const runtime = join(scratch, "fake-runtime.sh");
      const calls = join(scratch, "calls.txt");
      // A stand-in container runtime: records each call's arguments, refuses `run`, answers everything else with nothing.
      await writeFile(runtime, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nif [ "$1" = "run" ]; then echo "stand-in runtime: no container" >&2; exit 125; fi\nexit 0\n`, "utf8");
      await chmod(runtime, 0o755);
      try {
        const run = async () => {
          await writeFile(calls, "", "utf8");
          const provider = createContainerSandboxProvider({ baseDir: join(scratch, "base"), binaryPath: runtime });
          const workspace = await provider.createWorkspace({ prefix: "network" });
          try {
            await settle(async () => provider.exec(workspace, { command: "true" }));
          } finally {
            await provider.destroyWorkspace(workspace);
          }
          const runCall = (await readFile(calls, "utf8")).split("\n").find((line) => line.startsWith("run "));
          return /--network (\S+)/u.exec(runCall ?? "")?.[1] ?? "no run call";
        };
        expect(await run(), CONTROL).toBe("none");
        expect(await withPollution(mode.options({ network: "host" }), run)).toBe("none");
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    });
  }
});

describe("(5e) a personal process's permission sync refuses only the request the listings refuse", () => {
  for (const mode of MODES) {
    it(`${mode.name} [personal-process.ts:414-427 syncPermissionPrompts, pushSyncedEvent] Object.prototype.userId: a sync with a good pending request and one whose userId only a get trap answers prompts the good one, records one permission.refused event that names the other and why, and stores both; syncing again adds nothing`, async () => {
      const run = async () => {
        const processes = new PersonalAgentProcessController(new InMemoryPersonalAgentProcessStore());
        const record = await processes.start({ agent: AGENT, serverUrl: "http://127.0.0.1:9" });
        const base = { status: "pending", toolName: "deploy", callId: "c0", runId: "run_0", traceId: "trace_run_0", agentId: "operator", sessionId: "session_run_0", reason: "Asks.", arguments: {}, argumentKeys: [], permissions: [], requestedAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z" };
        const good = { ...base, id: "perm_req_good" } as unknown as PermissionRequestRecord;
        const bad = trapOnly({ ...base, id: "perm_req_bad", requestedAt: "2000-01-02T00:00:00.000Z", userId: "alice" } as unknown as PermissionRequestRecord, ["userId"]);
        const synced = await settle(async () => (await processes.syncPermissionPrompts(record.id, { requests: [good, bad] })).events.filter((event) => event.kind.startsWith("permission.")).map((event) => [event.kind, own(event.metadata!, "permissionRequestId"), event.kind === "permission.refused" ? event.message : event.severity]));
        await processes.syncPermissionPrompts(record.id, { requests: [good, bad] });
        const stored = (await processes.get(record.id))!.events.filter((event) => event.kind.startsWith("permission.")).map((event) => [event.kind, own(event.metadata!, "permissionRequestId"), own(event.metadata!, "reason") ?? NONE]);
        return { synced, stored };
      };
      const expected = (refusal: (holder: string, field: string) => string) => {
        const reason = refusal("Permission request perm_req_bad", "userId").slice("threw ".length);
        return {
          synced: [["permission.prompt", "perm_req_good", "info"], ["permission.refused", "perm_req_bad", `Permission request perm_req_bad was not synced: ${reason}`]],
          stored: [["permission.prompt", "perm_req_good", NONE], ["permission.refused", "perm_req_bad", reason]]
        };
      };
      expect(await run(), CONTROL).toEqual(expected(TRAP_ONLY));
      expect(await withPollution(mode.options({ userId: "alice" }), run)).toEqual(expected(INHERITED_FIELD));
    });
  }
});

describe("(5f) an access policy, its roles and grants, the operation request and the principal are read as declared (the repair's repair, outside the 162: the same class as the re-check's defaultDecision)", () => {
  const ALL = [{ resource: "*", actions: ["*"] }];
  const NOT_A_POLICY = `threw Value is not a valid access policy ({ roles: [{ role, grants: [{ resource, actions, resourceIds? }] }], defaultDecision?: "allow"|"deny" }).`;
  const REQUIREMENT = [{ id: "x", label: "x", surface: "terminal", grants: ["execute"], scope: "sandbox", reason: "x", risk: "high", duration: "per-call" }] as never;
  const parsed = (value: unknown) => settle(async () => { parseOmegaAccessPolicy(value); return "parsed"; });
  const decided = (principal: unknown, request: unknown, policy: unknown) => settle(async () => authorizeOmegaOperation(principal as never, request as never, policy as never).decision);
  const viaTable = (policy: unknown, principal: unknown) => settle(async () => {
    const table = createSyscallTable({ policy: policy as never, auditLog: new InMemoryOmegaAuditLogStore(), grantsFor: () => ({ capabilities: [] }) });
    return (await table.authorize({ principal: principal as never, op: { toolName: "shell", callId: "c1" }, requirements: REQUIREMENT })).decision;
  });
  /** A policy whose roles and default are its class's getters (a prototype below Object.prototype): honoured, as before. */
  class GetterPolicy {
    get roles() { return [{ role: "viewer", grants: [{ resource: "tool", actions: ["invoke"] }] }]; }
    get defaultDecision() { return "allow" as const; }
  }
  const notIterable = (out: unknown) => (/^threw .* is not iterable/u.test(String(out)) ? "threw: not iterable" : out);
  for (const mode of MODES) {
    it(`${mode.name} [operation-authorization.ts:95, 222-223 policy.roles; harness-os/syscall/table.ts:230 base.roles] Object.prototype.roles = a role list: a policy with no roles of its own is refused by parseOmegaAccessPolicy and throws through authorizeOmegaOperation and the syscall table, never allows; a policy whose class's getters hold its roles and default still allows`, async () => {
      const run = async () => ({
        parse: await parsed({ defaultDecision: "deny" }),
        authorize: notIterable(await decided({ id: "u1", roles: ["viewer"] }, { action: "delete", resource: "tool" }, { defaultDecision: "deny" })),
        table: notIterable(await viaTable({ defaultDecision: "deny" }, { id: "agent:operator", roles: ["viewer"] })),
        classGetters: [await decided({ id: "u1", roles: ["viewer"] }, { action: "invoke", resource: "tool" }, new GetterPolicy()), await decided({ id: "u1", roles: [] }, { action: "delete", resource: "tool" }, new GetterPolicy())]
      });
      const expected = { parse: NOT_A_POLICY, authorize: "threw: not iterable", table: "threw: not iterable", classGetters: ["allow", "allow"] };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ roles: [{ role: "viewer", grants: ALL }] }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:88, 224-226 policy.defaultDecision in parseOmegaAccessPolicy] Object.prototype.defaultDecision = "maybe": a policy that names no default of its own is parsed, as declared, and denies; one whose own default is not allow or deny is still refused`, async () => {
      const run = async () => ({
        parse: [await parsed({ roles: [] }), await parsed({ roles: [], defaultDecision: "maybe" })],
        authorize: await decided({ id: "u1", roles: [] }, { action: "delete", resource: "tool" }, { roles: [] })
      });
      const expected = { parse: ["parsed", NOT_A_POLICY], authorize: "deny" };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ defaultDecision: "maybe" }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:96, 208-209 role.role] Object.prototype.role = "viewer": a role with no name of its own is refused by parseOmegaAccessPolicy and grants a viewer nothing; a role with its own name still allows`, async () => {
      const nameless = { roles: [{ grants: ALL }], defaultDecision: "deny" };
      const run = async () => ({
        parse: await parsed(nameless),
        authorize: await decided({ id: "u1", roles: ["viewer"] }, { action: "delete", resource: "tool" }, nameless),
        named: await decided({ id: "u1", roles: ["viewer"] }, { action: "delete", resource: "tool" }, { roles: [{ role: "viewer", grants: ALL }], defaultDecision: "deny" })
      });
      const expected = { parse: NOT_A_POLICY, authorize: "deny", named: "allow" };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ role: "viewer" }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:195-199, 353, 355 a grant's resource and actions] Object.prototype.resource = "*" and actions = ["*"]: a grant with neither of its own, or with no actions of its own, is refused by parseOmegaAccessPolicy and never allows; a grant with its own still allows`, async () => {
      const empty = { roles: [{ role: "viewer", grants: [{}] }], defaultDecision: "deny" };
      const noActions = { roles: [{ role: "viewer", grants: [{ resource: "tool" }] }], defaultDecision: "deny" };
      const run = async () => ({
        parse: [await parsed(empty), await parsed(noActions)],
        authorize: [await decided({ id: "u1", roles: ["viewer"] }, { action: "delete", resource: "tool" }, empty), await decided({ id: "u1", roles: ["viewer"] }, { action: "delete", resource: "tool" }, noActions)],
        own: await decided({ id: "u1", roles: ["viewer"] }, { action: "delete", resource: "tool" }, { roles: [{ role: "viewer", grants: ALL }], defaultDecision: "deny" })
      });
      const expected = { parse: [NOT_A_POLICY, NOT_A_POLICY], authorize: ["deny", "threw Cannot read properties of undefined (reading 'includes')"], own: "allow" };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ resource: "*", actions: ["*"] }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:353, 355 the request's resource and action] Object.prototype.resource = "tool" and action = "invoke": a request that names neither of its own, or no action of its own, matches no grant; one that names them still allows`, async () => {
      const policy = { roles: [{ role: "viewer", grants: [{ resource: "tool", actions: ["invoke"] }] }], defaultDecision: "deny" };
      const run = async () => ({
        unnamed: [await decided({ id: "u1", roles: ["viewer"] }, {}, policy), await decided({ id: "u1", roles: ["viewer"] }, { resource: "tool" }, policy)],
        named: await decided({ id: "u1", roles: ["viewer"] }, { action: "invoke", resource: "tool" }, policy)
      });
      const expected = { unnamed: ["deny", "deny"], named: "allow" };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ resource: "tool", action: "invoke" }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:359-360 the request's resourceId] Object.prototype.resourceId = "run_1": a request with no id of its own is not covered by a grant scoped to run_1; a request for run_1 still is`, async () => {
      const policy = { roles: [{ role: "viewer", grants: [{ resource: "run", actions: ["read"], resourceIds: ["run_1"] }] }], defaultDecision: "deny" };
      const run = async () => ({
        noId: await decided({ id: "u1", roles: ["viewer"] }, { action: "read", resource: "run" }, policy),
        run1: await decided({ id: "u1", roles: ["viewer"] }, { action: "read", resource: "run", resourceId: "run_1" }, policy)
      });
      const expected = { noId: "deny", run1: "allow" };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ resourceId: "run_1" }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:200-201, 357-358, 360 a grant's resourceIds] Object.prototype.resourceIds = ["run_2"]: a grant with no id scope of its own covers every id, as declared, and is parsed; one scoped to run_1 still covers only run_1`, async () => {
      const unscoped = { roles: [{ role: "viewer", grants: [{ resource: "run", actions: ["read"] }] }], defaultDecision: "deny" };
      const scoped = { roles: [{ role: "viewer", grants: [{ resource: "run", actions: ["read"], resourceIds: ["run_1"] }] }], defaultDecision: "deny" };
      const run = async () => ({
        parse: await parsed(unscoped),
        unscoped: await decided({ id: "u1", roles: ["viewer"] }, { action: "read", resource: "run", resourceId: "run_1" }, unscoped),
        scoped: [await decided({ id: "u1", roles: ["viewer"] }, { action: "read", resource: "run", resourceId: "run_1" }, scoped), await decided({ id: "u1", roles: ["viewer"] }, { action: "read", resource: "run", resourceId: "run_2" }, scoped)]
      });
      const expected = { parse: "parsed", unscoped: "allow", scoped: ["allow", "deny"] };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ resourceIds: ["run_2"] }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:89, 108; harness-os/syscall/table.ts:237, 240 principal.roles] Object.prototype.roles = ["admin"]: a principal with no roles of its own holds none, so authorizeOmegaOperation and the syscall table throw as on a clean prototype, never allow; a principal with its own admin role still allows`, async () => {
      const policy = { roles: [{ role: "admin", grants: ALL }], defaultDecision: "deny" };
      const run = async () => ({
        authorize: await decided({ id: "anon" }, { action: "delete", resource: "tool" }, policy),
        table: await viaTable(policy, { id: "agent:anon" }),
        admin: [await decided({ id: "u1", roles: ["admin"] }, { action: "delete", resource: "tool" }, policy), await viaTable(policy, { id: "agent:admin", roles: ["admin"] })]
      });
      const expected = { authorize: "threw Cannot read properties of undefined (reading 'length')", table: "threw Cannot read properties of undefined (reading 'includes')", admin: ["allow", "allow"] };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ roles: ["admin"] }), run)).toEqual(expected);
    });
  }
});

describe("(5g) a syscall requirement's surface and grants, and the authorization record's request fields, are their own (final check HIGH-A and MEDIUM-B; reviewer rows, lead ruling 322)", () => {
  const SYSCALL_DENIED = "threw capability 'execute' on surface 'terminal' (requirement 'sandbox-exec') is not granted to principal 'agent:operator'.";
  const NOT_A_POLICY = `threw Value is not a valid access policy ({ roles: [{ role, grants: [{ resource, actions, resourceIds? }] }], defaultDecision?: "allow"|"deny" }).`;
  const notIterable = (out: unknown) => (/^threw .* is not iterable/u.test(String(out)) ? "threw: not iterable" : out);
  const shellWith = (...permissions: object[]) => [{ name: "shell", description: "s", inputSchema: { type: "object" }, annotations: { permissions }, execute: () => ({}) }] as unknown as ToolDefinition[];
  const surfaces = (tools: ToolDefinition[]) => settle(async () => capabilitiesFromAllowedTools(tools).capabilities.map((capability) => `${String(capability.surface)}:${capability.grants.join("+")}`));
  const brokeredExec = (tools: ToolDefinition[]) => settle(async () => {
    const table = createSyscallTable({ policy: { roles: [], defaultDecision: "deny" }, auditLog: new InMemoryOmegaAuditLogStore(), grantsFor: () => capabilitiesFromAllowedTools(tools) });
    await createSyscallSandboxBroker(table, { id: "agent:operator", roles: [] })({ kind: "exec", detail: "true" });
    return "allowed";
  });
  const TERMINAL_READ = { id: "shell.read", label: "x", surface: "terminal", grants: ["read"], scope: "sandbox", reason: "x", risk: "low", duration: "per-call" };
  const NO_GRANTS = { id: "shell.exec", label: "x", surface: "terminal", scope: "sandbox", reason: "x", risk: "high", duration: "per-call" };
  const NO_SURFACE = { id: "shell.exec", label: "x", grants: ["execute"], scope: "sandbox", reason: "x", risk: "high", duration: "per-call" };
  const parsed = (value: unknown) => settle(async () => { parseOmegaAccessPolicy(value); return "parsed"; });
  for (const mode of MODES) {
    it(`${mode.name} [harness-os/syscall/capabilities.ts:39 requirement.grants] Object.prototype.grants = ["execute"]: a requirement with no grants of its own throws, as on a clean prototype, so the sandbox broker never allows exec; one with its own grants still grants terminal:execute`, async () => {
      const run = async () => ({
        capabilities: notIterable(await surfaces(shellWith(NO_GRANTS))),
        brokeredExec: notIterable(await brokeredExec(shellWith(NO_GRANTS))),
        declared: await surfaces(shellWith({ ...NO_GRANTS, grants: ["execute"] }))
      });
      const expected = { capabilities: "threw: not iterable", brokeredExec: "threw: not iterable", declared: ["terminal:execute"] };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ grants: ["execute"] }), run)).toEqual(expected);
    });

    it(`${mode.name} [harness-os/syscall/capabilities.ts:38, 42 requirement.surface] Object.prototype.surface = "terminal": a requirement with no surface of its own grants nothing on the terminal, alone or beside a terminal read, so the sandbox broker refuses exec`, async () => {
      const alone = shellWith(NO_SURFACE);
      const beside = shellWith(TERMINAL_READ, NO_SURFACE);
      const run = async () => ({ alone: [await surfaces(alone), await brokeredExec(alone)], beside: [await surfaces(beside), await brokeredExec(beside)] });
      const expected = { alone: [["undefined:execute"], SYSCALL_DENIED], beside: [["terminal:read", "undefined:execute"], SYSCALL_DENIED] };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ surface: "terminal" }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:102, 117 the record's resourceId and the allow reason] Object.prototype.resourceId = "run_9": a request with no id of its own is recorded with none and its reasons name none, allowed or denied; a request for run_9 is still recorded with it`, async () => {
      const unscoped = { roles: [{ role: "viewer", grants: [{ resource: "run", actions: ["read"] }] }], defaultDecision: "deny" as const };
      const scoped = { roles: [{ role: "viewer", grants: [{ resource: "run", actions: ["read"], resourceIds: ["run_9"] }] }], defaultDecision: "deny" as const };
      const record = (policy: typeof unscoped, request: object) => {
        const authorization = authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, request as never, policy);
        return { decision: authorization.decision, resourceId: ownOr(authorization, "resourceId"), reasons: authorization.reasons };
      };
      const run = async () => ({
        allowed: record(unscoped, { action: "read", resource: "run" }),
        denied: record(scoped, { action: "read", resource: "run" }),
        named: record(scoped, { action: "read", resource: "run", resourceId: "run_9" })
      });
      const expected = {
        allowed: { decision: "allow", resourceId: NONE, reasons: ['role "viewer" grants read on run'] },
        denied: { decision: "deny", resourceId: NONE, reasons: ["no grant for read on run among roles [viewer]; default deny"] },
        named: { decision: "allow", resourceId: "run_9", reasons: ['role "viewer" grants read on run/run_9'] }
      };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ resourceId: "run_9" }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:102, 109, 115-116 the record's action and resource and the reasons] Object.prototype.action = "invoke" and resource = "tool": a request that names no action, or no resource, of its own is denied and recorded with none, as on a clean prototype, and one a wildcard grant allows is recorded with none; a request that names both is still allowed and recorded with them`, async () => {
      const policy = { roles: [{ role: "viewer", grants: [{ resource: "tool", actions: ["invoke"] }] }], defaultDecision: "deny" as const };
      const wildcard = { roles: [{ role: "viewer", grants: [{ resource: "*", actions: ["*"] }] }], defaultDecision: "deny" as const };
      const record = (request: object, under: typeof policy = policy) => {
        const authorization = authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, request as never, under);
        return { decision: authorization.decision, action: ownOr(authorization, "action"), resource: ownOr(authorization, "resource"), reasons: authorization.reasons };
      };
      const run = async () => ({ noAction: record({ resource: "tool" }), noResource: record({ action: "invoke" }), wildcard: record({}, wildcard), named: record({ action: "invoke", resource: "tool" }) });
      const expected = {
        noAction: { decision: "deny", action: NONE, resource: "tool", reasons: ["no grant for undefined on tool among roles [viewer]; default deny"] },
        noResource: { decision: "deny", action: "invoke", resource: NONE, reasons: ["no grant for invoke on undefined among roles [viewer]; default deny"] },
        wildcard: { decision: "allow", action: NONE, resource: NONE, reasons: ['role "viewer" grants undefined on undefined'] },
        named: { decision: "allow", action: "invoke", resource: "tool", reasons: ['role "viewer" grants invoke on tool'] }
      };
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ action: "invoke", resource: "tool" }), run)).toEqual(expected);
    });

    it(`${mode.name} [operation-authorization.ts:200-201 isAccessGrant resourceIds; final check LOW-4] Object.prototype.resourceIds = [1]: a grant with no id scope of its own is parsed, as declared; one whose own resourceIds holds a number is still refused`, async () => {
      const run = async () => [
        await parsed({ roles: [{ role: "viewer", grants: [{ resource: "run", actions: ["read"] }] }], defaultDecision: "deny" }),
        await parsed({ roles: [{ role: "viewer", grants: [{ resource: "run", actions: ["read"], resourceIds: [1] }] }], defaultDecision: "deny" })
      ];
      expect(await run(), CONTROL).toEqual(["parsed", NOT_A_POLICY]);
      expect(await withPollution(mode.options({ resourceIds: [1] }), run)).toEqual(["parsed", NOT_A_POLICY]);
    });
  }
});
