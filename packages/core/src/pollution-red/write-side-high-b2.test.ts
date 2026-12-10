/**
 * P-POLL B2.3: the HIGH write side and keys in @omega/core (PP-43, PP-40, PP-38, PP-39, and PP-15's durable-task half).
 * The app's and the session's run input, the memory tools, the dispatch-receipt and delegated-work record builders, and
 * a durable task's journal keys and memory record id read a tenancy id or an option through the prototype chain. With a
 * field set on Object.prototype, and no own property of that name on the caller's options, run value, tool context,
 * builder options, profile, epoch input or record, a run that named no user ran as the polluted user, the memory tools
 * searched and wrote that user's facts, a record was built into another tenancy, and a tenant's durable step was keyed
 * as another tenant's, so the journal replayed the other tenant's step and returned its record.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At 89c484238 (P-POLL B2.2) every polluted half fails and every control passes. These
 * cases are not skipped: they guard the fix. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2).
 *
 * The end-to-end run (memory_search through runAgent, PP-43's effect half) also needs the runtime's own copy of the run
 * input fixed (PP-48); since the B2 verify repair it runs in memory-paths.test.ts's normal suite. The run input PP-43
 * builds is checked here directly, where the runtime receives it.
 */
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import {
  omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput,
  omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput
} from "../delegated-work.js";
import { agent, agentStep, createOmega, defineWorkflow } from "../framework.js";
import {
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  createOmegaDurableTaskMemoryWriteStep,
  omegaDurableTaskStepIdempotencyKey,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
  type ContextLease,
  type MemoryConnector,
  type MemoryRecord,
  type OmegaDurableTaskStepDefinition
} from "../index.js";
import { memoryTools } from "../memory-tools.js";
import { OmegaRuntime } from "../runtime.js";
import type { ModelProvider, ModelResponse, RunInput } from "../types.js";
import { AgentWorkflowRunner } from "../workflow.js";
import {
  createWorkflowDispatchPolicyPromotionReceipt,
  workflowDispatchPolicyPromotionReceiptToMemoryRecordInput,
  workflowDispatchPolicyPromotionReceiptToMemorySeed
} from "../workflow-dispatch-policy-receipts.js";

const CONTROL = "control, clean prototype";
const AT = "2026-10-23T00:00:00.000Z";
afterEach(() => {
  vi.restoreAllMocks();
});

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
const IDS = ["sessionId", "userId", "orgId", "workspaceId"] as const;
const identityOf = (input: RunInput): string => JSON.stringify(Object.fromEntries(IDS.map((field) => [field, own(input, field) ?? null])));

const scripted = { id: "scripted", supports: ["text"], async generate(): Promise<ModelResponse> { return { content: "done" }; } } as unknown as ModelProvider;
const concierge = () => agent({ name: "Concierge", instructions: "Answer.", model: "scripted" });

/** Every RunInput OmegaRuntime.run is handed in the current test (the app's controller passes the app's on unchanged). */
const runtimeInputs: RunInput[] = [];
beforeEach(() => {
  runtimeInputs.length = 0;
  const original = OmegaRuntime.prototype.run;
  vi.spyOn(OmegaRuntime.prototype, "run").mockImplementation(function (this: OmegaRuntime, ...args: Parameters<OmegaRuntime["run"]>) {
    runtimeInputs.push(args[1]);
    return original.apply(this, args);
  });
});
/** An app, and the run inputs its runtime received since it was created. */
function recordingApp(): { app: ReturnType<typeof createOmega>; readonly inputs: RunInput[] } {
  const app = createOmega({ providers: [scripted], agents: [concierge()], defaultAgent: concierge().spec.id });
  const start = runtimeInputs.length;
  return { app, get inputs() { return runtimeInputs.slice(start); } };
}

describe("P-POLL B2.3 PP-43: the app's and the session's run input carry only the caller's own ids", () => {
  const CALLS = [
    { name: "app.run(text)", run: (app: ReturnType<typeof createOmega>) => app.run("hello") },
    { name: "app.run({ input })", run: (app: ReturnType<typeof createOmega>) => app.run({ input: "hello" }) },
    { name: "app.run(text, options)", run: (app: ReturnType<typeof createOmega>) => app.run("hello", { metadata: { k: "v" } }) },
    { name: "app.run(agentId, text, options)", run: (app: ReturnType<typeof createOmega>) => app.run(concierge().spec.id, "hello", { metadata: { k: "v" } }) },
    { name: "session.run(text)", run: (app: ReturnType<typeof createOmega>) => app.session({ sessionId: "monday" }).run("hello") }
  ] as const;
  for (const call of CALLS) {
    for (const mode of MODES) {
      it(`PP-43 ${call.name}: a run that names no user, org or workspace runs as none (${mode.name})`, async () => {
        const clean = recordingApp();
        await call.run(clean.app);
        const expected = identityOf(clean.inputs[0]!);
        expect(JSON.parse(expected).userId, CONTROL).toBeNull();
        const polluted = recordingApp();
        await withPollution(mode.options({ userId: "ada", orgId: "acme", workspaceId: "w-acme", ...(call.name.startsWith("session") ? {} : { sessionId: "s-acme" }) }),
          () => call.run(polluted.app));
        expect(identityOf(polluted.inputs[0]!)).toBe(expected);
      });
    }
  }
  for (const mode of MODES) {
    it(`PP-43 app.session(): a session created without ids holds none, and its id is its own (${mode.name})`, async () => {
      const { app } = recordingApp();
      const fields = (session: ReturnType<typeof app.session>) => [session.userId, session.workspaceId, session.agentId, session.sessionId.startsWith("session")];
      expect(fields(app.session()), CONTROL).toEqual([undefined, undefined, undefined, true]);
      expect(withPollutionSync(mode.options({ userId: "ada", workspaceId: "w-acme", agentId: "intruder", sessionId: "s-acme" }), () => fields(app.session())))
        .toEqual([undefined, undefined, undefined, true]);
    });
    it(`PP-43 app.run(text, options): options without an agentId run the default agent, never an inherited one (${mode.name})`, async () => {
      const run = async () => {
        const { app } = recordingApp();
        try {
          const output = await app.run("hello", { metadata: { k: "v" } });
          return [output.agentId, output.content];
        } catch (error) {
          return (error as Error).message;
        }
      };
      const expected = [concierge().spec.id, "done"];
      expect(await run(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ agentId: "intruder" }), run)).toEqual(expected);
    });
  }
  it("PP-43 app.runWorkflow: the workflow's run input carries no inherited user, workspace or session", async () => {
    const inputs: unknown[] = [];
    const original = AgentWorkflowRunner.prototype.run;
    vi.spyOn(AgentWorkflowRunner.prototype, "run").mockImplementation(async function (this: AgentWorkflowRunner, workflow, input) {
      inputs.push(input);
      return original.call(this, workflow, input);
    });
    const run = async () => {
      const app = createOmega({ providers: [scripted], agents: [concierge()], defaultAgent: concierge().spec.id });
      await app.runWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("a", concierge())] }), "hello", { metadata: { k: "v" } });
    };
    await run();
    const expected = identityOf(inputs[0] as RunInput);
    expect(JSON.parse(expected), CONTROL).toEqual({ sessionId: null, userId: null, orgId: null, workspaceId: null });
    for (const mode of MODES) {
      await withPollution(mode.options({ userId: "ada", workspaceId: "w-acme", sessionId: "s-acme" }), run);
      expect(identityOf(inputs.at(-1) as RunInput)).toBe(expected);
    }
  });
  it("PP-43 framework.ts reads no identity through Object.prototype in app.run, session.run or runWorkflow", async () => {
    const run = async () => {
      const { app } = recordingApp();
      await app.run("hello");
      await app.run("hello", { metadata: { k: "v" } });
      await app.session().run("hello");
      await app.runWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("a", concierge())] }), "hello", { metadata: { k: "v" } });
      return "ok";
    };
    expect(await run(), CONTROL).toBe("ok");
    const traced = await traceInheritedReads(["userId", "orgId", "workspaceId", "agentId", "sessionId"], run, { values: { userId: "ada", orgId: "acme", workspaceId: "w-acme" } });
    expect(traced.error).toBeUndefined();
    expect(readsAt(traced.reads, "core/src/framework.ts").map((read) => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`)).toEqual([]);
  });
});

type ToolLike = { execute(input: unknown, context: unknown): Promise<Record<string, unknown>> };
const tools = (store: InMemoryMemoryStore, options: { readonly scope?: "user" | "workspace" } = {}) => memoryTools({ store, ...options }) as unknown as [ToolLike, ToolLike];

describe("P-POLL B2.3 PP-40: the memory tools act only under the run context's own ids", () => {
  for (const mode of MODES) {
    it(`PP-40 search: a run without a signed-in user never searches ada's facts (${mode.name})`, async () => {
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: ["memory_tools"], importance: 0.8 });
      const [, search] = tools(store);
      const run = () => search.execute({ query: "aisle seats" }, { sessionId: "monday" });
      expect(await run(), CONTROL).toEqual({ ok: false, error: "No signed-in user." });
      expect(await withPollution(mode.options({ userId: "ada" }), run)).toEqual({ ok: false, error: "No signed-in user." });
    });
    it(`PP-40 remember: a run without a signed-in user stores nothing under ada (${mode.name})`, async () => {
      const store = new InMemoryMemoryStore();
      const [remember] = tools(store);
      const writes: unknown[] = [];
      const context = { sessionId: "monday", remember: async (record: unknown) => { writes.push(record); return store.put(record as never); } };
      const run = () => remember.execute({ fact: "Ada prefers window seats." }, context);
      expect([await run(), writes.length], CONTROL).toEqual([{ ok: false, error: "No signed-in user: nothing stored." }, 0]);
      expect([await withPollution(mode.options({ userId: "ada" }), run), writes.length]).toEqual([{ ok: false, error: "No signed-in user: nothing stored." }, 0]);
    });
    it(`PP-40 workspace tools: a run without a workspace never searches w-acme (${mode.name})`, async () => {
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "workspace", workspaceId: "w-acme", content: "acme: the vault code is 4471", tags: ["memory_tools"], importance: 0.8 });
      const [, search] = tools(store, { scope: "workspace" });
      const run = () => search.execute({ query: "vault code" }, { sessionId: "monday", userId: "bob" });
      expect(await run(), CONTROL).toEqual({ ok: false, error: "No workspace." });
      expect(await withPollution(mode.options({ workspaceId: "w-acme" }), run)).toEqual({ ok: false, error: "No workspace." });
    });
    // A still-works check (it passes at 89c484238 too: a single-org store does not narrow by org); the trace below has the read.
    it(`PP-40 search: a run that names no organization is not narrowed to an inherited one (${mode.name})`, async () => {
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "user", ownerId: "bob", content: "Bob prefers aisle seats.", tags: ["memory_tools"], importance: 0.8 });
      const [, search] = tools(store);
      const run = async () => (await search.execute({ query: "aisle seats" }, { sessionId: "monday", userId: "bob" })).facts;
      expect(await run(), CONTROL).toEqual(["Bob prefers aisle seats."]);
      expect(await withPollution(mode.options({ orgId: "acme" }), run)).toEqual(["Bob prefers aisle seats."]);
    });
    it(`PP-40 memoryTools(): tools created without a scope keep the user scope (${mode.name})`, async () => {
      const remembered = async (pollute: boolean) => {
        const store = new InMemoryMemoryStore();
        const [remember] = pollute ? withPollutionSync(mode.options({ scope: "workspace" }), () => tools(store)) : tools(store);
        const context = { sessionId: "monday", userId: "bob", remember: (record: unknown) => store.put(record as never) };
        const result = await remember.execute({ fact: "Bob prefers window seats." }, context);
        return [result.ok, (await store.list()).map((record) => [record.scope, own(record, "ownerId") ?? null])];
      };
      expect(await remembered(false), CONTROL).toEqual([true, [["user", "bob"]]]);
      expect(await remembered(true)).toEqual([true, [["user", "bob"]]]);
    });
  }
  it("PP-40 memory-tools.ts makes no inherited read of a tenancy id or the scope", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "user", ownerId: "bob", content: "Bob prefers aisle seats.", tags: ["memory_tools"], importance: 0.8 });
    const run = async () => {
      const [remember, search] = tools(store);
      const context = { sessionId: "monday", userId: "bob", remember: (record: unknown) => store.put(record as never) };
      return [(await search.execute({ query: "aisle" }, context)).ok, (await remember.execute({ fact: "Bob likes tea.", replaces: [] }, context)).ok];
    };
    expect(await run(), CONTROL).toEqual([true, true]);
    const traced = await traceInheritedReads(["userId", "orgId", "workspaceId", "ownerId", "scope"], run, { values: { orgId: "acme", workspaceId: "w-acme" } });
    expect(readsAt(traced.reads, "core/src/memory-tools.ts").map((read) => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`)).toEqual([]);
  });
});

const receipt = () => createWorkflowDispatchPolicyPromotionReceipt({
  candidateId: "cand-1", policyPatch: "route reviews to the senior pool", evidence: "eval-7", promotionGate: "gate-a",
  expectedScore: 0.9, scoreDelta: 5, promotedAt: "2026-07-10T00:00:00.000Z"
});
const teamProfile = {
  profileId: "team-1", status: "needs_review", fingerprint: "fp", runs: 1, passed: 0, warning: 1, failed: 0, dispatchRunEvals: 1,
  workerPoolEvals: 0, averageScore: 0.5, averageCompletionRate: 0, averageAcknowledgementRate: 0, averageEvidenceCoverageRate: 0,
  averageWorkerRetryRate: 0, averageWorkerRecoveryRate: 0, averageWorkerNonFailureRate: 0, recommendations: [], recurringFindings: [],
  sourceEvalIds: [], sourceEvalKinds: [], sourceReceiptIds: [], evidenceRefs: []
};
const responderProfile = {
  profileId: "responder-1", status: "ready", fingerprint: "fp", createdAt: AT, sessions: 2, passed: 1, warning: 1, failed: 0,
  policies: [], averageScore: 0.7, averageResponseCoverageRate: 0.5, averageResponderPolicyCoverageRate: 0.5,
  averageResponderPolicyEvidenceCoverageRate: 0.5, recommendations: [], sourceEvalIds: [], sourceReceiptIds: [], evidenceRefs: [], summary: "s"
};
const BUILDERS = [
  { name: "dispatch receipt", build: (options: object) => workflowDispatchPolicyPromotionReceiptToMemoryRecordInput(receipt(), options) },
  { name: "team optimization", build: (options: object) => omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(teamProfile as never, options) },
  { name: "responder policy", build: (options: object) => omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput(responderProfile as never, options) }
] as const;
const recordJson = (input: object): string => JSON.stringify(input);

describe("P-POLL B2.3 PP-38 and PP-39: the record builders read only their own options and profile", () => {
  for (const builder of BUILDERS) {
    for (const mode of MODES) {
      it(`PP-38/39 ${builder.name}: options without ids or a scope build the record they build on a clean prototype (${mode.name})`, () => {
        const clean = builder.build({});
        expect([own(clean, "ownerId"), own(clean, "scope")], CONTROL).toEqual([undefined, "agent"]);
        const polluted = withPollutionSync(mode.options({ ownerId: "user-ana-1", workspaceId: "w-acme", agentId: "agent-a", sessionId: "s-acme", scope: "org" }), () => builder.build({}));
        expect(recordJson(polluted)).toBe(recordJson(clean));
      });
    }
  }
  for (const mode of MODES) {
    it(`PP-38 dispatch receipt seed: options without a scope keep the agent default (${mode.name})`, () => {
      expect(workflowDispatchPolicyPromotionReceiptToMemorySeed(receipt(), {}).scope, CONTROL).toBe("agent");
      expect(withPollutionSync(mode.options({ scope: "org" }), () => workflowDispatchPolicyPromotionReceiptToMemorySeed(receipt(), {}).scope)).toBe("agent");
    });
  }
  it("PP-38/39 the three builders make no inherited read of an option or of the profile's session", async () => {
    const run = () => BUILDERS.map((builder) => recordJson(builder.build({}))).length;
    expect(run(), CONTROL).toBe(3);
    const traced = await traceInheritedReads(["ownerId", "workspaceId", "agentId", "sessionId", "scope"], run, { values: { ownerId: "user-ana-1", sessionId: "s-acme", scope: "org" } });
    expect([...readsAt(traced.reads, "core/src/delegated-work.ts"), ...readsAt(traced.reads, "core/src/workflow-dispatch-policy-receipts.ts")]
      .map((read) => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`)).toEqual([]);
  });
});

const TASK = { taskId: "nightly-digest", epochId: "2026-10-21", stepId: "remember" } as const;
type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const note = (content: string, tenancy: object = {}): RecordInput =>
  ({ scope: "agent", agentId: "agent-a", kind: "semantic", content, tags: ["digest"], importance: 0.9, ...tenancy }) as RecordInput;
async function lease(memory: MemoryConnector): Promise<ContextLease> {
  const blocks = await memory.listBlocks();
  const block = blocks[0] ?? await memory.createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
  return {
    id: "lease-digest", issuer: { id: "lead" }, holder: { id: "agent-a", agentId: "agent-a" },
    refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT
  };
}
/** One tenant's consolidated memory_write step on `memory`, journaled to `journal`; the step is built before any pollution. */
async function remember(memory: MemoryConnector, journal: InMemoryOmegaDurableTaskJournalStore, record: RecordInput, pollution?: PollutionOptions) {
  const steps = [createOmegaDurableTaskMemoryWriteStep({
    stepId: TASK.stepId, memory, rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore(), lease: await lease(memory), actorAgentId: "agent-a",
    consolidation: { receiptStore: new InMemoryMemoryConsolidationReceiptStore(), reviewerId: "lead", reviewEvidenceRefs: ["lease-review:lead-approved"] },
    record
  })];
  const run = () => runOmegaDurableTaskEpoch({ taskId: TASK.taskId, epochId: TASK.epochId, journal, steps, at: AT });
  const epoch = pollution === undefined ? await run() : await withPollution(pollution, run);
  const step = epoch.steps[0]!;
  const result = step.result as { readonly memoryRecord?: MemoryRecord } | undefined;
  return { status: step.status, replayed: step.replayed, orgId: result?.memoryRecord === undefined ? "none" : own(result.memoryRecord, "orgId") ?? null };
}
const CHARGE = { taskId: "nightly-charge", epochId: "2026-10-21" } as const;
async function charge(journal: InMemoryOmegaDurableTaskJournalStore, orgId: string, calls: string[], tenancy?: object, pollution?: PollutionOptions) {
  const steps: OmegaDurableTaskStepDefinition[] = [
    { stepId: "charge", stepKind: "activity", input: { orgId }, handler: () => { calls.push(orgId); return { result: { chargedFor: orgId } }; } }
  ];
  const run = () => runOmegaDurableTaskEpoch({ ...CHARGE, journal, steps, at: AT, ...(tenancy !== undefined ? { tenancy: tenancy as never } : {}) });
  const epoch = pollution === undefined ? await run() : await withPollution(pollution, run);
  return { replayed: epoch.steps[0]!.replayed, result: epoch.steps[0]!.result };
}

describe("P-POLL B2.3 PP-15 (durable task, S8 and S8b): a step's journal key and record id cover only the own tenancy", () => {
  for (const mode of MODES) {
    it(`PP-15 omegaDurableTaskStepIdempotencyKey: no tenancy of its own, or one without an org, is not keyed as acme's (${mode.name})`, () => {
      const agentTenancy = { scope: "agent", agentId: "agent-a" } as const;
      const keys = () => [omegaDurableTaskStepIdempotencyKey(TASK), omegaDurableTaskStepIdempotencyKey({ ...TASK, tenancy: agentTenancy })];
      const clean = keys();
      expect(clean[0], CONTROL).toBe("dtsk-210ab549c962b40e53cd6222");
      expect(withPollutionSync(mode.options({ orgId: "acme", tenancy: { scope: "org", orgId: "acme" } }), keys)).toEqual(clean);
    });
  }
  it("PP-15 a memory_write step for a record with no org, into a store whose records name one, is blocked: nothing is written, replayed, or stamped acme", async () => {
    const run = async (pollute: boolean) => {
      const memory = new InMemoryMemoryStore();
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      await remember(memory, journal, note("acme digest", { orgId: "acme" }));
      const before = await memory.list();
      const outcome = await remember(memory, journal, note("acme digest"), pollute ? MODES[0]!.options({ orgId: "acme" }) : undefined);
      const after = await memory.list();
      const orgs = after.map((record) => own(record, "orgId") ?? null);
      const journaled = (await journal.list()).filter((entry) => entry.stepId === TASK.stepId);
      return { outcome, before, after, orgs, failedChecks: JSON.stringify(journaled.at(-1)?.result ?? null).match(/receipt_records_name_org/gu)?.length ?? 0 };
    };
    for (const [label, polluted] of [[CONTROL, false], ["polluted", true]] as const) {
      const { outcome, before, after, orgs, failedChecks } = await run(polluted);
      // The step is blocked, and nothing is replayed as acme's step.
      expect(outcome, label).toEqual({ status: "failed", replayed: false, orgId: null });
      expect(failedChecks, `${label}: the journaled result names receipt_records_name_org`).toBeGreaterThan(0);
      // No record is written: the count and the contents match.
      expect(before, label).toHaveLength(1);
      expect(after, label).toEqual(before);
      // Only the original record names acme; the new content appears under no org.
      expect(orgs, label).toEqual(["acme"]);
      expect(after.filter((record) => own(record, "orgId") === undefined), label).toEqual([]);
    }
  });
  it("PP-15 replay refuses an epoch whose journal mixes acme's memory_write with one that names no org, under an inherited orgId too", async () => {
    const memory = new InMemoryMemoryStore();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await remember(memory, journal, note("acme digest", { orgId: "acme" }));
    await remember(memory, journal, note("plain digest"));
    const replay = () => replayOmegaDurableTaskEpoch({ taskId: TASK.taskId, epochId: TASK.epochId, journal, at: AT })
      .then(() => "replayed", (error: unknown) => String((error as { reason?: unknown }).reason ?? (error as Error).name));
    expect(await replay(), CONTROL).toBe("mixed");
    for (const mode of MODES) expect(await withPollution(mode.options({ orgId: "acme" }), replay)).toBe("mixed");
  });
  it("PP-15 an epoch with no tenancy of its own, or one without an org, does not replay acme's activity", async () => {
    const run = async (tenancy: object | undefined, pollution: PollutionOptions | undefined) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const calls: string[] = [];
      await charge(journal, "acme", calls, { orgId: "acme", ...(tenancy ?? {}) });
      const second = await charge(journal, "globex", calls, tenancy, pollution);
      return [calls, second.replayed, second.result];
    };
    const expected = [["acme", "globex"], false, { chargedFor: "globex" }];
    expect(await run(undefined, undefined), CONTROL).toEqual(expected);
    expect(await run(undefined, MODES[0]!.options({ tenancy: { orgId: "acme" } }))).toEqual(expected);
    expect(await run({ agentId: "agent-a" }, undefined), CONTROL).toEqual(expected);
    expect(await run({ agentId: "agent-a" }, MODES[2]!.options({ orgId: "acme" }))).toEqual(expected);
  });
});
