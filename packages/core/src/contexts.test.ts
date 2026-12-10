import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  EchoModelProvider,
  FileContextRepairPolicyStore,
  type ContextRepairPolicyStore,
  FileContextVersionRegistry,
  FileContextVersionRepairPolicyApplicationStore,
  InMemoryContextRepairPolicyStore,
  InMemoryContextVersionRegistry,
  InMemoryContextVersionRepairPolicyApplicationStore,
  InMemoryMemoryStore,
  OmegaRuntime,
  ProviderRegistry,
  SqliteContextRepairPolicyStore,
  assembleContextPack,
  renderContextPack,
  applyContextRepairPolicyRollback,
  applyContextVersionRepairPolicy,
  compareContextVersionRepair,
  contextRepairPolicyRecordToJson,
  contextRepairPolicyRecordToPatch,
  contextRepairPolicyRollbackApplicationToJson,
  contextRepairPolicyRollbackRehearsalToJson,
  createContextRepairPolicyStoreAdapter,
  createContextVersionRepairOptimizationPlan,
  createDocumentContextRepairPolicyStore,
  createKeyValueContextRepairPolicyStore,
  createSqlContextRepairPolicyStore,
  evaluateContextRepairPolicyRollbackRehearsal,
  rehearseContextVersionRepairOptimizationPlan,
  contextVersionRecordDiffToJson,
  contextVersionRecordToJson,
  contextVersionRepairOptimizationPlanToJson,
  contextVersionRepairComparisonToJson,
  contextVersionRepairPolicyApplicationToJson,
  contextVersionRepairRehearsalToJson,
  diffContextVersionRecords,
  formatContextVersionRecord,
  formatContextRepairPolicyRecord,
  formatContextVersionRepairOptimizationPlan,
  formatContextVersionRepairComparison,
  formatContextVersionRepairPolicyApplication,
  formatContextVersionRepairRehearsal,
  planContextRepairPolicyPromotion,
  summarizeContextRepairPolicyRecord,
  summarizeContextVersionRepairOptimizationPlan,
  summarizeContextVersionRepairComparison,
  summarizeContextVersionRepairPolicyApplication,
  summarizeContextVersionRepairRehearsal,
  type AgentSpec,
  type ContextAssemblyOptions,
  type ContentPart,
  type ContextVersionRepairPolicyApplication,
  type JsonObject,
  type MemoryRecallDetail,
  type ModelProvider,
  type ModelRequest,
  type RuntimeContext
} from "./index.js";

const agent: AgentSpec = {
  id: "agent_context_test",
  name: "Context Test Agent",
  instructions: "Answer with cited memory.",
  model: "echo",
  memory: {
    enabled: true,
    scopes: ["workspace", "agent"],
    topK: 5,
    contextBudget: 500
  }
};

/**
 * The recall observer.
 *
 * The gap this pins is not "no emitter": `runtime.ts` had one. It is that the emitter was gated on a
 * NON-EMPTY recall, so the one case an operator actually needs to see — the agent recalled nothing —
 * produced silence, and nothing anywhere measured the search itself.
 */
describe("assembleContextPack recall observer", () => {
  it("reports the measurement, and reports it for an EMPTY recall too", async () => {
    const memory = new InMemoryMemoryStore();
    const details: MemoryRecallDetail[] = [];

    const pack = await assembleContextPack({
      memory,
      agent,
      input: { input: "anything at all", workspaceId: "ws_context" },
      context: runtimeContext(),
      onRecalled: (detail) => details.push(detail)
    });

    expect(pack.entries).toHaveLength(0);
    // The empty case still reports. This is the whole row: "why did the agent not remember X".
    expect(details).toHaveLength(1);
    expect(details[0]!.resultCount).toBe(0);
    expect(details[0]!.entryCount).toBe(0);
    expect(details[0]!.scopes).toEqual(["workspace", "agent"]);
    expect(details[0]!.latencyMs).toBeGreaterThanOrEqual(0);
    expect(typeof details[0]!.mode).toBe("string");
  });

  it("carries no query text and no recalled content — measurements and closed labels only", async () => {
    const memory = new InMemoryMemoryStore();
    const secret = "SUPPLIER_MARGIN_IS_FORTY_ONE_PERCENT";
    await memory.put({ scope: "workspace", workspaceId: "ws_context", content: secret, tags: [], importance: 0.9 });
    const details: MemoryRecallDetail[] = [];

    await assembleContextPack({
      memory,
      agent,
      input: { input: `what is the ${secret} figure`, workspaceId: "ws_context" },
      context: runtimeContext(),
      onRecalled: (detail) => details.push(detail)
    });

    expect(details).toHaveLength(1);
    const serialized = JSON.stringify(details[0]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("what is the");
  });

  it("does not fire when the agent has no memory policy — no recall happened, so there is nothing to report", async () => {
    const memory = new InMemoryMemoryStore();
    const details: MemoryRecallDetail[] = [];
    await assembleContextPack({
      memory,
      agent: { ...agent, memory: { enabled: false, scopes: [] } },
      input: { input: "hello", workspaceId: "ws_context" },
      context: runtimeContext(),
      onRecalled: (detail) => details.push(detail)
    });
    expect(details).toHaveLength(0);
  });

  it("is fail-soft: an observer that throws cannot fail the turn it was describing", async () => {
    const memory = new InMemoryMemoryStore();
    await expect(
      assembleContextPack({
        memory,
        agent,
        input: { input: "hello", workspaceId: "ws_context" },
        context: runtimeContext(),
        onRecalled: () => {
          throw new Error("observer exploded");
        }
      })
    ).resolves.toBeDefined();
  });
});

describe("assembleContextPack semantic query projection", () => {
  it("keeps binary transports and part metadata out of memory search and the context pack", async () => {
    const memory = new InMemoryMemoryStore();
    const search = vi.spyOn(memory, "search");
    const dataSentinel = "BINARY_CONTEXT_QUERY_SENTINEL";
    const urlSentinel = "https://private.example.invalid/context-query-secret";
    const metadataKeySentinel = "private_metadata_key";
    const metadataValueSentinel = "PRIVATE_METADATA_VALUE_SENTINEL";
    const goalText = "Recall the procedure relevant to the attached diagram.";
    const input: ContentPart[] = [
      { type: "text", text: goalText },
      {
        type: "image",
        mimeType: "image/png",
        data: dataSentinel,
        url: urlSentinel,
        metadata: { [metadataKeySentinel]: metadataValueSentinel }
      }
    ];

    const pack = await assembleContextPack({
      memory,
      agent,
      input: { input, workspaceId: "ws_context" },
      context: runtimeContext()
    });

    expect(search).toHaveBeenCalledOnce();
    const searchText = search.mock.calls[0]![0].text;
    expect(searchText).toBe(pack.query);
    expect(pack.query).toContain(goalText);
    expect(pack.query).toContain('[image mime="image/png" source=embedded+url]');
    for (const secret of [dataSentinel, urlSentinel, metadataKeySentinel, metadataValueSentinel]) {
      expect(searchText).not.toContain(secret);
      expect(pack.query).not.toContain(secret);
    }
  });
});

describe("ContextVersionRegistry", () => {
  it("captures rendered context versions, persists them, and diffs memory refs", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-contexts-"));
    const storePath = path.join(tmp, "contexts.json");
    try {
      const memory = new InMemoryMemoryStore();
      const block = await memory.createBlock({
        label: "core-profile",
        scope: "workspace",
        workspaceId: "ws_context",
        content: "Always cite context versions in release evidence.",
        agentIds: [agent.id],
        readOnly: true,
        tags: ["release"]
      });
      const firstMemory = await memory.put({
        scope: "workspace",
        workspaceId: "ws_context",
        agentId: agent.id,
        kind: "procedural",
        content: "Run focused checks before full gates.",
        tags: ["testing"],
        importance: 0.8
      });
      const context = runtimeContext();
      const registry = new FileContextVersionRegistry(storePath);
      const first = await registry.capture({
        pack: await assembleContextPack({
          memory,
          // W-ON-1: the default answer contract (~700 tokens) alone exceeds the 500-token budget; widen it so the pack stays within budget
          agent: { ...agent, memory: { ...agent.memory!, sharedBlockIds: [block.id], contextBudget: 5000 } },
          input: { input: "Which checks should run first?", workspaceId: "ws_context" },
          context
        }),
        agent,
        context,
        label: "baseline",
        capture: "rendered"
      });

      expect(first.contextVersionId).toMatch(/^ctxv_/);
      expect(first.rendered).toContain("Run focused checks before full gates.");
      expect(first.version.refs.map((ref) => ref.id)).toEqual(expect.arrayContaining([firstMemory.id, block.id]));
      expect(contextVersionRecordToJson(first)).toMatchObject({
        id: first.id,
        label: "baseline",
        rendered: first.rendered
      });
      expect(formatContextVersionRecord(first)).toContain("Omega context version");

      await memory.put({
        scope: "workspace",
        workspaceId: "ws_context",
        agentId: agent.id,
        kind: "procedural",
        content: "Run release gates after focused tests pass.",
        tags: ["release"],
        importance: 0.9
      });
      const second = await registry.capture({
        pack: await assembleContextPack({
          memory,
          // W-ON-1: same widened budget as the baseline pack
          agent: { ...agent, memory: { ...agent.memory!, sharedBlockIds: [block.id], contextBudget: 5000 } },
          input: { input: "Which release gates should run?", workspaceId: "ws_context" },
          context: { ...context, runId: "run_context_2", traceId: "trace_context_2" }
        }),
        agent,
        context: { ...context, runId: "run_context_2", traceId: "trace_context_2" },
        label: "candidate"
      });
      const diff = diffContextVersionRecords(first, second);

      expect(diff.changed).toBe(true);
      expect(contextVersionRecordDiffToJson(diff).stats).toMatchObject({
        added: expect.any(Number)
      });
      const repairComparison = compareContextVersionRepair(first, second, { maxOmitted: 0, minAddedRefs: 1 });
      expect(repairComparison.ready).toBe(true);
      expect(repairComparison.direction).toBe("mixed");
      expect(summarizeContextVersionRepairComparison(repairComparison)).toMatchObject({
        ready: true,
        failedChecks: 0,
        changed: true
      });
      expect(contextVersionRepairComparisonToJson(repairComparison).checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "freshness", status: "passed" }),
        expect.objectContaining({ kind: "ref_coverage", status: "passed" })
      ]));
      expect(formatContextVersionRepairComparison(repairComparison)).toContain("Context repair comparison");
      const optimizationPlan = createContextVersionRepairOptimizationPlan(repairComparison, {
        contextStorePath: storePath,
        minScoreToPromote: 0.7
      });
      expect(optimizationPlan.status).toBe("review_required");
      expect(optimizationPlan.actions.map((action) => action.kind)).toEqual(expect.arrayContaining(["index_repair_evidence", "rehearse_repair"]));
      expect(summarizeContextVersionRepairOptimizationPlan(optimizationPlan)).toMatchObject({
        comparisonId: repairComparison.id,
        ready: true,
        promoteReady: false
      });
      expect(contextVersionRepairOptimizationPlanToJson(optimizationPlan).actions).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "rehearse_repair" })
      ]));
      expect(formatContextVersionRepairOptimizationPlan(optimizationPlan)).toContain("Context repair optimization");
      const rehearsal = rehearseContextVersionRepairOptimizationPlan(optimizationPlan);
      expect(rehearsal.status).toBe("review_required");
      expect(rehearsal.promoteReady).toBe(false);
      expect(summarizeContextVersionRepairRehearsal(rehearsal)).toMatchObject({
        planId: optimizationPlan.id,
        warningChecks: expect.any(Number)
      });
      expect(contextVersionRepairRehearsalToJson(rehearsal).checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "rehearsal_evidence", status: "warning" })
      ]));
      const reviewActionIds = optimizationPlan.actions
        .filter((action) => action.status === "review_required")
        .map((action) => action.id);
      const rehearseActionIds = optimizationPlan.actions
        .filter((action) => action.kind === "rehearse_repair")
        .map((action) => action.id);
      const readyRehearsal = rehearseContextVersionRepairOptimizationPlan(optimizationPlan, {
        reviewedActionIds: reviewActionIds,
        completedActionIds: rehearseActionIds,
        rehearsalEvidenceRefs: ["workflow_eval_context_repair_rehearsal"]
      });
      expect(readyRehearsal.status).toBe("ready");
      expect(readyRehearsal.promoteReady).toBe(true);
      expect(formatContextVersionRepairRehearsal(readyRehearsal)).toContain("Context repair rehearsal");
      const unreviewedApplication = applyContextVersionRepairPolicy(readyRehearsal);
      expect(unreviewedApplication.status).toBe("review_required");
      expect(unreviewedApplication.applied).toBe(false);
      expect(contextVersionRepairPolicyApplicationToJson(unreviewedApplication).checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "actor_review", status: "warning" })
      ]));
      const policyApplication = applyContextVersionRepairPolicy(readyRehearsal, {
        actorId: "release-reviewer",
        applicationEvidenceRefs: ["release_context_repair_policy_review"]
      });
      expect(policyApplication.status).toBe("applied");
      expect(policyApplication.decision).toBe("promote_candidate");
      expect(policyApplication.policyPatch).toMatchObject({
        preferredContextRecordId: second.id,
        rollbackContextRecordId: first.id
      });
      expect(summarizeContextVersionRepairPolicyApplication(policyApplication)).toMatchObject({
        rehearsalId: readyRehearsal.id,
        applied: true,
        applyReady: true
      });
      expect(formatContextVersionRepairPolicyApplication(policyApplication)).toContain("Context repair policy application");
      const applicationStore = new FileContextVersionRepairPolicyApplicationStore(path.join(tmp, "context-repair-policies.json"));
      await applicationStore.save(policyApplication);
      expect(await applicationStore.get(policyApplication.id)).toMatchObject({
        id: policyApplication.id,
        policyId: "context_repair_policy"
      });
      expect(await applicationStore.latest({ policyId: "context_repair_policy" })).toMatchObject({
        id: policyApplication.id
      });
      expect(await applicationStore.list({ status: "applied" })).toHaveLength(1);
      const reloadedApplicationStore = new FileContextVersionRepairPolicyApplicationStore(path.join(tmp, "context-repair-policies.json"));
      expect(await reloadedApplicationStore.list({ after: second.id })).toHaveLength(1);
      const memoryApplicationStore = new InMemoryContextVersionRepairPolicyApplicationStore();
      await memoryApplicationStore.save(policyApplication);
      expect(await memoryApplicationStore.latest({ decision: "promote_candidate" })).toMatchObject({
        id: policyApplication.id
      });
      const promotionPlan = planContextRepairPolicyPromotion({
        application: policyApplication,
        status: "accepted",
        ownerId: "memory-platform",
        reviewerId: "release-reviewer",
        reviewNotes: "Accepted after rehearsal evidence."
      });
      expect(promotionPlan.ready).toBe(true);
      expect(promotionPlan.createInput).toBeDefined();
      const policyStorePath = path.join(tmp, "context-repair-policy-records.json");
      const policyStore = new FileContextRepairPolicyStore(policyStorePath);
      const firstPolicy = await policyStore.save(promotionPlan.createInput!);
      expect(firstPolicy.status).toBe("accepted");
      expect(formatContextRepairPolicyRecord(firstPolicy)).toContain("Context repair policy record");
      expect(contextRepairPolicyRecordToPatch(firstPolicy)).toMatchObject({
        preferredContextRecordId: second.id,
        rollbackContextRecordId: first.id,
        applicationId: policyApplication.id
      });
      expect(summarizeContextRepairPolicyRecord(firstPolicy)).toMatchObject({
        policyId: "context_repair_policy",
        version: 1,
        status: "accepted"
      });
      expect(contextRepairPolicyRecordToJson(firstPolicy)).toMatchObject({
        id: firstPolicy.id,
        policyPatch: expect.objectContaining({ preferredContextRecordId: second.id })
      });
      const secondApplication = applyContextVersionRepairPolicy(readyRehearsal, {
        generatedAt: "2030-01-01T00:00:00.000Z",
        actorId: "release-reviewer",
        applicationEvidenceRefs: ["release_context_repair_policy_review", "post_release_context_review"]
      });
      const secondPromotionPlan = planContextRepairPolicyPromotion({
        application: secondApplication,
        status: "promoted",
        ownerId: "memory-platform",
        reviewerId: "release-reviewer"
      });
      expect(secondPromotionPlan.ready).toBe(true);
      const secondPolicy = await policyStore.save(secondPromotionPlan.createInput!);
      expect(secondPolicy).toMatchObject({
        status: "promoted",
        version: 2,
        previousVersionId: firstPolicy.id
      });
      expect(await policyStore.latest({ policyId: "context_repair_policy" })).toMatchObject({
        id: secondPolicy.id
      });
      expect(await policyStore.list({ statuses: ["accepted", "promoted"] })).toHaveLength(2);
      const rollbackRehearsal = evaluateContextRepairPolicyRollbackRehearsal(secondPolicy, firstPolicy);
      expect(rollbackRehearsal).toMatchObject({
        status: "ready",
        restorable: true,
        rollbackPolicyRecordId: firstPolicy.id
      });
      expect(contextRepairPolicyRollbackRehearsalToJson(rollbackRehearsal)).toMatchObject({
        policyPatch: expect.objectContaining({ sourcePolicyRecordId: firstPolicy.id })
      });
      const rollbackDryRun = applyContextRepairPolicyRollback(secondPolicy, firstPolicy, rollbackRehearsal);
      expect(rollbackDryRun).toMatchObject({
        status: "dry_run",
        passed: true,
        policyPatch: expect.objectContaining({ sourcePolicyRecordId: firstPolicy.id })
      });
      const rollbackNeedsApproval = applyContextRepairPolicyRollback(secondPolicy, firstPolicy, rollbackRehearsal, { execute: true });
      expect(rollbackNeedsApproval.status).toBe("needs_approval");
      const rollbackApplied = applyContextRepairPolicyRollback(secondPolicy, firstPolicy, rollbackRehearsal, {
        execute: true,
        approved: true,
        approvalId: "context-repair-rollback-approval",
        approvedBy: "release-reviewer"
      });
      expect(contextRepairPolicyRollbackApplicationToJson(rollbackApplied)).toMatchObject({
        status: "applied",
        restoredPolicy: expect.objectContaining({ id: firstPolicy.id, status: "promoted" }),
        retiredPolicy: expect.objectContaining({ id: secondPolicy.id, status: "retired" })
      });
      const reloadedPolicyStore = new FileContextRepairPolicyStore(policyStorePath);
      expect(await reloadedPolicyStore.list({ candidateContextRecordId: second.id })).toHaveLength(2);
      const memoryPolicyStore = new InMemoryContextRepairPolicyStore();
      await memoryPolicyStore.save(promotionPlan.createInput!);
      expect(await memoryPolicyStore.latest("context_repair_policy")).toMatchObject({
        id: firstPolicy.id
      });
      const sqlitePolicyStorePath = path.join(tmp, "context-repair-policy-records.sqlite");
      const sqlitePolicyStore = await SqliteContextRepairPolicyStore.open(sqlitePolicyStorePath);
      const sqliteFirstPolicy = await sqlitePolicyStore.save(promotionPlan.createInput!);
      const sqliteSecondPolicy = await sqlitePolicyStore.save(secondPromotionPlan.createInput!);
      expect(sqliteSecondPolicy).toMatchObject({
        id: secondPolicy.id,
        version: 2,
        previousVersionId: sqliteFirstPolicy.id
      });
      expect(await sqlitePolicyStore.list({ statuses: ["accepted", "promoted"] })).toHaveLength(2);
      const sqliteRollbackRehearsal = evaluateContextRepairPolicyRollbackRehearsal(sqliteSecondPolicy, sqliteFirstPolicy);
      expect(sqliteRollbackRehearsal.status).toBe("ready");
      await sqlitePolicyStore.promote(sqliteFirstPolicy.id, { reviewerId: "release-reviewer" });
      await sqlitePolicyStore.retire(sqliteSecondPolicy.id, { reviewerId: "release-reviewer" });
      expect(await sqlitePolicyStore.latest({ status: "promoted" })).toMatchObject({
        id: sqliteFirstPolicy.id
      });
      sqlitePolicyStore.close();
      const reloadedSqlitePolicyStore = await SqliteContextRepairPolicyStore.open(sqlitePolicyStorePath);
      expect(await reloadedSqlitePolicyStore.get(sqliteSecondPolicy.id)).toMatchObject({
        status: "retired"
      });
      reloadedSqlitePolicyStore.close();
      const adapterRecords = new Map<string, JsonObject>();
      const adapterLocks: string[] = [];
      const adapterStore = createContextRepairPolicyStoreAdapter({
        kind: "test-distributed",
        getRecord({ id }) {
          return adapterRecords.get(id);
        },
        listRecords() {
          return Array.from(adapterRecords.values());
        },
        upsertRecord({ payload, indexes }) {
          expect(indexes.policyId).toBe("context_repair_policy");
          adapterRecords.set(indexes.id, payload as unknown as JsonObject);
        },
        async withPolicyLock({ policyId, run }) {
          adapterLocks.push(policyId);
          return run();
        }
      });
      const adapterFirstPolicy = await adapterStore.save(promotionPlan.createInput!);
      const adapterSecondPolicy = await adapterStore.save(secondPromotionPlan.createInput!);
      expect(adapterSecondPolicy).toMatchObject({
        id: secondPolicy.id,
        version: 2,
        previousVersionId: adapterFirstPolicy.id
      });
      await adapterStore.promote(adapterFirstPolicy.id, { reviewerId: "release-reviewer" });
      await adapterStore.retire(adapterSecondPolicy.id, { reviewerId: "release-reviewer" });
      expect(await adapterStore.latest({ status: "promoted" })).toMatchObject({
        id: adapterFirstPolicy.id
      });
      expect(adapterLocks).toEqual(expect.arrayContaining(["context_repair_policy"]));

      const sqlRows = new Map<string, JsonObject>();
      const sqlTables: string[] = [];
      const sqlStore = createSqlContextRepairPolicyStore({
        table: "context_policy_records",
        getRecord({ table, id }) {
          sqlTables.push(table);
          return sqlRows.get(id);
        },
        listRecords({ table }) {
          sqlTables.push(table);
          return Array.from(sqlRows.values());
        },
        upsertRecord({ table, payload, indexes }) {
          sqlTables.push(table);
          expect(indexes.version).toBeGreaterThan(0);
          sqlRows.set(indexes.id, payload as unknown as JsonObject);
        }
      });
      const sqlFirstPolicy = await sqlStore.save(promotionPlan.createInput!);
      const sqlSecondPolicy = await sqlStore.save(secondPromotionPlan.createInput!);
      expect(sqlSecondPolicy.previousVersionId).toBe(sqlFirstPolicy.id);
      expect(await sqlStore.list({ policyId: "context_repair_policy" })).toHaveLength(2);
      expect(sqlTables).toEqual(expect.arrayContaining(["context_policy_records"]));

      const kvRecords = new Map<string, JsonObject>();
      const kvLocks: string[] = [];
      const kvStore = createKeyValueContextRepairPolicyStore({
        keyPrefix: "omega:test-context-policy:",
        getJson({ key }) {
          return kvRecords.get(key);
        },
        listJsonByPrefix({ keyPrefix }) {
          return Array.from(kvRecords.entries())
            .filter(([key]) => key.startsWith(keyPrefix))
            .map(([, record]) => record);
        },
        setJson({ key, payload }) {
          kvRecords.set(key, payload as unknown as JsonObject);
        },
        async withPolicyLock({ lockKey, run }) {
          kvLocks.push(lockKey);
          return run();
        }
      });
      const kvFirstPolicy = await kvStore.save(promotionPlan.createInput!);
      const kvSecondPolicy = await kvStore.save(secondPromotionPlan.createInput!);
      await kvStore.promote(kvFirstPolicy.id, { reviewerId: "release-reviewer" });
      await kvStore.retire(kvSecondPolicy.id, { reviewerId: "release-reviewer" });
      expect(await kvStore.latest({ status: "promoted" })).toMatchObject({
        id: kvFirstPolicy.id
      });
      expect(kvLocks.some((key) => key.includes("context_repair_policy"))).toBe(true);

      const documents = new Map<string, JsonObject>();
      const documentStore = createDocumentContextRepairPolicyStore({
        collection: "context_policy_records",
        getDocument({ key }) {
          const document = typeof key.id === "string" ? documents.get(key.id) : undefined;
          return document?.payload as JsonObject | undefined;
        },
        queryDocuments() {
          return Array.from(documents.values()).map((document) => document.payload as JsonObject);
        },
        putDocument({ key, document, payload, indexes }) {
          expect(indexes.status).toMatch(/accepted|promoted/);
          expect(document.payload).toMatchObject({ id: indexes.id });
          if (typeof key.id === "string") {
            documents.set(key.id, { ...document, payload: payload as unknown as JsonObject });
          }
        }
      });
      const documentFirstPolicy = await documentStore.save(promotionPlan.createInput!);
      await documentStore.save(secondPromotionPlan.createInput!);
      expect(await documentStore.get(documentFirstPolicy.id)).toMatchObject({
        id: documentFirstPolicy.id
      });
      expect(await documentStore.list({ statuses: ["accepted", "promoted"] })).toHaveLength(2);
      expect(JSON.parse(await readFile(policyStorePath, "utf8"))).toMatchObject({
        contextRepairPolicies: [
          expect.objectContaining({ id: firstPolicy.id }),
          expect.objectContaining({ id: secondPolicy.id, previousVersionId: firstPolicy.id })
        ]
      });
      expect((await registry.latest({ agentId: agent.id }))?.id).toBe(second.id);

      const loaded = new FileContextVersionRegistry(storePath);
      expect(await loaded.list({ agentId: agent.id })).toHaveLength(2);
      expect((await loaded.get(first.id))?.contextVersionId).toBe(first.contextVersionId);
      expect(JSON.parse(await readFile(storePath, "utf8"))).toMatchObject({
        version: 1,
        contextVersions: [expect.objectContaining({ id: first.id }), expect.objectContaining({ id: second.id })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("lets OmegaRuntime capture the context version used for a run", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "workspace",
      workspaceId: "ws_runtime_context",
      agentId: agent.id,
      kind: "semantic",
      content: "Runtime context versions should be queryable after each run.",
      tags: ["context"],
      importance: 0.7
    });
    const contexts = new InMemoryContextVersionRegistry();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      memory,
      contextVersions: contexts
    });
    // W-ON-1: the default answer contract (~700 tokens) alone exceeds the 500-token budget and budget-first recall drops the evidence; widen the budget
    const output = await runtime.run({ ...agent, memory: { ...agent.memory!, contextBudget: 5000 } }, {
      input: "What should be queryable?",
      workspaceId: "ws_runtime_context",
      sessionId: "session_runtime_context"
    });
    const contextVersion = (output.metadata as JsonObject).contextVersion as JsonObject;
    const records = await contexts.list({ agentId: agent.id, sessionId: "session_runtime_context" });

    expect(contextVersion.id).toMatch(/^ctxrec_/);
    expect(records).toHaveLength(1);
    expect(records[0]!.id).toBe(contextVersion.id);
    expect(records[0]!.version.refs.map((ref) => ref.id)).toHaveLength(1);
  });
});

describe("file-backed context stores - concurrent flushes", () => {
  it("racing saves never interleave a shared temp file or fail a rename (atomic write per flush)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-contexts-race-"));
    try {
      const storePath = path.join(tmp, "applications.json");
      const store = new FileContextVersionRepairPolicyApplicationStore(storePath);
      // Fire every save WITHOUT awaiting between them so each flush races the same target file.
      // The old `${filePath}.${pid}.tmp` shape interleaved writes into one shared temp and let an
      // earlier rename strand later ones (ENOENT); per-flush O_EXCL temps close both holes.
      const saved = await Promise.all(Array.from({ length: 8 }, (_, i) => store.save(raceApplication(i))));
      expect(new Set(saved.map((application) => application.id)).size).toBe(8);

      const reloaded = new FileContextVersionRepairPolicyApplicationStore(storePath);
      expect(await reloaded.list()).toHaveLength(8);
      const strayTemps = (await readdir(tmp)).filter((name) => name.includes(".tmp"));
      expect(strayTemps).toEqual([]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("context repair policy promotion is single-active (OMEGA-QA-050)", () => {
  function promotionApplication(suffix: string): ContextVersionRepairPolicyApplication {
    return {
      ...raceApplication(0),
      id: `app_promote_${suffix}`,
      rehearsalId: `rehearsal_promote_${suffix}`,
      policyId: "context_repair_policy_promotion",
      evidenceRefs: [`evidence_promote_${suffix}`],
      summary: `promotion application ${suffix}`
    };
  }

  function promotionInput(suffix: string) {
    return planContextRepairPolicyPromotion({
      application: promotionApplication(suffix),
      status: "promoted",
      reviewerId: "release-reviewer"
    }).createInput!;
  }

  async function promoteTwo(store: ContextRepairPolicyStore) {
    const first = await store.save(promotionInput("one"));
    const second = await store.save(promotionInput("two"));
    return { first, second };
  }

  it("leaves exactly one promoted version in the in-memory store", async () => {
    const store = new InMemoryContextRepairPolicyStore();
    const { first, second } = await promoteTwo(store);
    expect(second.version).toBe(2);
    const promoted = (await store.list({ policyId: "context_repair_policy_promotion" }))
      .filter((record) => record.status === "promoted");
    expect(promoted.map((record) => record.id)).toEqual([second.id]);
    expect((await store.get(first.id))?.status).toBe("superseded");
    expect((await store.get(first.id))?.metadata).toMatchObject({ supersededBy: second.id });
  });

  it("persists the supersession through the file store", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-ctx-policy-supersede-"));
    try {
      const filePath = path.join(tmp, "records.json");
      const { first, second } = await promoteTwo(new FileContextRepairPolicyStore(filePath));
      const reopened = await new FileContextRepairPolicyStore(filePath).list({ policyId: "context_repair_policy_promotion" });
      expect(reopened.filter((record) => record.status === "promoted").map((record) => record.id)).toEqual([second.id]);
      expect(reopened.find((record) => record.id === first.id)?.status).toBe("superseded");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("holds in the sqlite store", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-ctx-policy-sqlite-"));
    try {
      const store = await SqliteContextRepairPolicyStore.open(path.join(tmp, "records.sqlite"));
      const { first, second } = await promoteTwo(store);
      expect((await store.list({ policyId: "context_repair_policy_promotion", status: "promoted" })).map((r) => r.id))
        .toEqual([second.id]);
      expect((await store.get(first.id))?.status).toBe("superseded");
      store.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("holds in the adapter store", async () => {
    const records = new Map<string, JsonObject>();
    const store = createContextRepairPolicyStoreAdapter({
      kind: "test-supersede",
      getRecord({ id }) {
        return records.get(id);
      },
      listRecords() {
        return Array.from(records.values());
      },
      upsertRecord({ payload, indexes }) {
        records.set(indexes.id, payload as unknown as JsonObject);
      }
    });
    const { first, second } = await promoteTwo(store);
    expect((await store.list({ policyId: "context_repair_policy_promotion", status: "promoted" })).map((r) => r.id))
      .toEqual([second.id]);
    expect((await store.get(first.id))?.status).toBe("superseded");
  });

  it("keeps the superseded predecessor a valid rollback target", async () => {
    const store = new InMemoryContextRepairPolicyStore();
    const { first, second } = await promoteTwo(store);
    const rehearsal = evaluateContextRepairPolicyRollbackRehearsal((await store.get(second.id))!, (await store.get(first.id))!);
    expect(rehearsal.status).toBe("ready");
    expect(rehearsal.checks.find((check) => check.id === "rollback_policy_release_ready")?.status).toBe("passed");
  });

  it("is idempotent when the same application is promoted twice", async () => {
    const store = new InMemoryContextRepairPolicyStore();
    const first = await store.save(promotionInput("one"));
    const repeat = await store.save(promotionInput("one"));
    expect(repeat.id).toBe(first.id);
    expect(repeat.version).toBe(1);
    expect((await store.list({ policyId: "context_repair_policy_promotion", status: "promoted" }))).toHaveLength(1);
  });

  it("keeps minting fresh version numbers after a supersession", async () => {
    const store = new InMemoryContextRepairPolicyStore();
    await promoteTwo(store);
    const third = await store.save(promotionInput("three"));
    expect(third.version).toBe(3);
    expect((await store.list({ policyId: "context_repair_policy_promotion", status: "promoted" }))).toHaveLength(1);
  });
});

function raceApplication(i: number): ContextVersionRepairPolicyApplication {
  return {
    id: `app_race_${i}`,
    rehearsalId: `rehearsal_race_${i}`,
    planId: "plan_race",
    comparisonId: "comparison_race",
    before: "ctxrec_before",
    after: "ctxrec_after",
    generatedAt: "2026-01-01T00:00:00.000Z",
    policyId: "context_repair_policy_race",
    status: "applied",
    decision: "promote_candidate",
    applied: true,
    dryRun: false,
    applyReady: true,
    candidateContextRecordId: "ctxrec_after",
    rollbackContextRecordId: "ctxrec_before",
    evidenceRefs: [`evidence_race_${i}`],
    policyPatch: { preferredContextRecordId: "ctxrec_after" },
    checks: [],
    summary: `race application ${i}`
  };
}

function runtimeContext(): RuntimeContext {
  return {
    runId: "run_context_1",
    traceId: "trace_context_1",
    agent,
    sessionId: "session_context",
    workspaceId: "ws_context"
  };
}

// W-001. A shared block that names an owner or a workspace belongs to that identity. A run that
// carries a different identity, or none at all, must not receive it: before this fix a run with no
// userId received every owned block, because the store skips the owner check when the filter has none.
describe("shared memory blocks respect the block's owner and workspace", () => {
  async function runWithSharedBlocks(input: { readonly userId?: string; readonly workspaceId?: string }): Promise<string> {
    const memory = new InMemoryMemoryStore();
    const owned = await memory.createBlock({
      label: "alice-profile",
      content: "Alice passport X1234567.",
      scope: "user",
      ownerId: "alice"
    });
    const workspaceBlock = await memory.createBlock({
      label: "ws-a-runbook",
      content: "Workspace A rotates keys on Fridays.",
      scope: "workspace",
      workspaceId: "ws_a"
    });
    const open = await memory.createBlock({
      label: "house-style",
      content: "Answer in one sentence.",
      scope: "agent"
    });
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "capture",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        return { content: "ok" };
      }
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), memory });
    await runtime.run(
      {
        id: "profile_agent",
        name: "Profile Agent",
        instructions: "Answer.",
        model: "capture",
        memory: { enabled: true, scopes: ["user", "workspace"], sharedBlockIds: [owned.id, workspaceBlock.id, open.id] }
      },
      { input: "What do you know about me?", sessionId: "s1", ...input }
    );
    return JSON.stringify(requests[0]?.messages ?? []);
  }

  it("gives an owned block to its owner only, and never to a run with no userId", async () => {
    expect(await runWithSharedBlocks({ userId: "alice" })).toContain("Alice passport X1234567.");
    expect(await runWithSharedBlocks({ userId: "bob" })).not.toContain("Alice passport X1234567.");
    const anonymous = await runWithSharedBlocks({});
    expect(anonymous).not.toContain("Alice passport X1234567.");
    // A block with no owner and no workspace is still shared with every run.
    expect(anonymous).toContain("Answer in one sentence.");
  });

  it("gives a workspace block to runs in that workspace only, and never to a run with no workspaceId", async () => {
    expect(await runWithSharedBlocks({ workspaceId: "ws_a" })).toContain("Workspace A rotates keys on Fridays.");
    expect(await runWithSharedBlocks({ workspaceId: "ws_b" })).not.toContain("Workspace A rotates keys on Fridays.");
    expect(await runWithSharedBlocks({})).not.toContain("Workspace A rotates keys on Fridays.");
  });
});

// Session-grouped rendering of recalled conversation turns (sessionGroupedContext): on by default for agent recall, own data false turns it off.
describe("assembleContextPack sessionGroupedContext", () => {
  async function groupedStore(): Promise<InMemoryMemoryStore> {
    const memory = new InMemoryMemoryStore();
    const put = (session: string, index: number, timestamp: string, role: "user" | "assistant", content: string) =>
      memory.put({
        scope: "workspace", workspaceId: "ws_context", kind: "episodic", tags: ["conversation"], importance: 0.3, content,
        metadata: { source: {
          version: "conversation-raw/v1", conversationId: session, sessionId: session, turnIndex: index, turnId: `${session}:${index}`,
          speaker: role === "user" ? "dana" : agent.id, role, timestamp, coordinateSystem: "stored-record",
          originalSpan: { start: 0, end: content.length }, participants: [{ id: "dana", name: "Dana" }, { id: agent.id, name: agent.name }]
        } }
      });
    await put("b", 1, "2026-01-08T09:00:00.000Z", "assistant", "Great progress with Max.");
    await put("a", 0, "2026-01-01T10:00:00.000Z", "user", "I adopted a beagle named Max.");
    await memory.put({ scope: "workspace", workspaceId: "ws_context", kind: "semantic", tags: [], importance: 0.5, content: "Max is a beagle who likes the park." });
    await put("b", 0, "2026-01-08T09:00:00.000Z", "user", "Max learned to sit.");
    return memory;
  }
  const assemble = async (memory: InMemoryMemoryStore, options?: object) => renderContextPack(await assembleContextPack({
    memory, agent: { ...agent, memory: { ...agent.memory!, contextBudget: undefined } },
    input: { input: "What did Max the beagle learn?", workspaceId: "ws_context" }, context: runtimeContext(),
    ...(options === undefined ? {} : { options: options as ContextAssemblyOptions })
  }));

  it("runtime context pack renders grouped sessions when ON", async () => {
    const memory = await groupedStore();
    // W-ON-1: default answerFromRecalledEvidence renders a header with no ctxv id; opt it out so the legacy versioned header this test compares is kept
    const off = (await assemble(memory, { answerFromRecalledEvidence: false, sessionGroupedContext: false })).split("\n");
    const on = (await assemble(memory, { answerFromRecalledEvidence: false, sessionGroupedContext: true })).split("\n");
    const row = (content: string, label: string) => {
      const offRow = off.find((line) => line.endsWith(content) || line.includes(` ${content}`))!;
      const at = offRow.lastIndexOf(content);
      return `${offRow.slice(0, at)}${label}${offRow.slice(at)}`;
    };
    const start = on.indexOf("Session 1 — 2026-01-01T10:00:00.000Z");
    expect(start).toBeGreaterThan(0);
    // Everything above the sessions is unchanged, apart from the header's context version id: a grouped
    // pack is its own version.
    const unversioned = (lines: string[]) => lines.map((line) => line.replace(/ctxv_[0-9a-f]+/u, "ctxv_"));
    expect(unversioned(on.slice(0, start))).toStrictEqual(unversioned(off.slice(0, start)));
    expect(on[0]).not.toBe(off[0]);
    expect(on.slice(start)).toStrictEqual([
      "Session 1 — 2026-01-01T10:00:00.000Z",
      row("I adopted a beagle named Max.", "User: "),
      "Session 2 — 2026-01-08T09:00:00.000Z",
      row("Max learned to sit.", "User: "),
      row("Great progress with Max.", "Assistant: "),
      "Other memories:",
      row("Max is a beagle who likes the park.", "")
    ]);
  });

  it("sessionGroupedContext false is the ungrouped pack; a string, inherited or a throwing accessor counts as unset and keeps the default ON", async () => {
    const memory = await groupedStore();
    const omitted = await assemble(memory);
    const off = await assemble(memory, { sessionGroupedContext: false });
    expect(off).not.toBe(omitted);
    expect(off).not.toContain("Session 1 — ");
    expect(omitted).toContain("Session 1 — ");
    const get = vi.fn(() => { throw new Error("sessionGroupedContext getter ran"); });
    for (const options of [
      { sessionGroupedContext: "false" },
      Object.create({ sessionGroupedContext: false }),
      Object.defineProperty({}, "sessionGroupedContext", { get, enumerable: true })
    ]) expect(await assemble(memory, options)).toBe(omitted);
    expect(get).not.toHaveBeenCalled();
    expect(await assemble(memory, { sessionGroupedContext: true })).toBe(omitted);
  });
});
