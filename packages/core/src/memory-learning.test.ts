import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ContinualLearningEngine,
  FileLearningStore,
  FileMemoryConsolidationReceiptStore,
  FileMemoryConsolidationRollbackApplyStore,
  FileMemoryStore,
  MemoryFileCipher,
  InMemoryLearningStore,
  InMemoryMemoryStore,
  filterMemoryRecordsForScopeIdentity,
  InMemoryEvalRegistry,
  InMemoryLearningArtifactReviewStore,
  InMemoryLearningReleaseChecklistStore,
  InMemoryLearningSkillStore,
  InMemoryLearningRunbookStore,
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryMemoryConsolidationRollbackApplyStore,
  InMemoryWorkflowCommunicationPolicyStore,
  InMemoryRegressionPackStore,
  MemorySnapshotBundleStore,
  SqliteLearningStore,
  SqliteMemoryStore,
  assembleContextPack,
  assertMemorySnapshotMigrationApplicable,
  buildContextPack,
  createLearningSignalsFromExperience,
  captureLearningFromEvalRunRecord,
  captureLearningFromSimulationResult,
  captureLearningFromTraceEvents,
  captureLearningFromTraceLearningTrend,
  createLearningArtifactPlan,
  createLearningArtifactPlanFromCommunicationTraceReview,
  createLearningArtifactPlanFromSharedMemoryLeaseRemediationPlan,
  createLearningArtifactPlanFromWorkflowCommunicationPolicyPromotion,
  createLearningArtifactPlanFromTraceTrendRemediationPlan,
  createLearningExperiencesFromTraceEvents,
  createTraceLearningTrend,
  createTraceTrendRemediationPlan,
  createLearningArtifactPlanFromWorkflowCommunicationProtocolEvolution,
  applyLearningArtifactReviewById,
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationRollbackApplyProofReceipt,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  createMemoryConsolidationCycleDueState,
  createMemoryRestCyclePressureFromBundle,
  materializeLearningArtifactPlan,
  queueLearningArtifactReviews,
  planWorkflowCommunicationPolicyPromotion,
  planWorkflowCommunicationProtocolEvolution,
  createMemoryConflictReview,
  createMemoryConflictPolicyReview,
  createMemorySnapshotMigrationReview,
  diffContextPackVersions,
  diffMemorySnapshotBundles,
  evaluateMemorySnapshotMigrationApply,
  isMemoryConnector,
  memoryConflictPolicyReviewToJson,
  memoryConsolidationApplyResultToJson,
  memoryConsolidationPlanToJson,
  memoryConsolidationApplyRehearsalToJson,
  memoryConsolidationRollbackApplyResultToJson,
  memoryConsolidationUndoRehearsalToJson,
  memoryConsolidationCycleResultToJson,
  memoryConsolidationReceiptToJson,
  memoryRestCyclePressureToJson,
  memoryConflictReviewToJson,
  memorySnapshotBundleDiffToJson,
  memorySnapshotBundleToJson,
  memorySnapshotMigrationApplyDecisionToJson,
  memorySnapshotMigrationReviewToJson,
  omegaLifelongLearningArchitecture,
  renderMemoryContext,
  reviewCommunicationTrace,
  applyMemoryConsolidationRollback,
  rehearseMemoryConsolidationApply,
  rehearseMemoryConsolidationUndo,
  runMemoryConsolidationCycle,
  SkillRegistry,
  summarizeMemoryConsolidationApplyResult,
  summarizeMemoryConsolidationApplyRehearsal,
  summarizeMemoryConsolidationRollbackApplyResult,
  summarizeMemoryConsolidationUndoRehearsal,
  summarizeContextPack,
  summarizeLearningSkillRecord,
  summarizeMemoryConsolidationReceipt,
  summarizeMemoryRestCyclePressure,
  learningArtifactPlanToJson,
  lifelongLearningArchitectureToJson,
  type AgentSpec,
  type JsonObject,
  type MemoryLink,
  type SimulationResult,
  type TraceEvent,
  type WorkflowOptimizationResult
} from "./index.js";

describe("persistent memory and context packs", () => {
  it("SqliteMemoryStore survives a simulated restart (fresh instance, same DB file)", async () => {
    // Enterprise durability proof: a record written through one SqliteMemoryStore
    // instance must be readable by a brand-new instance opened on the same DB file,
    // i.e. it survives a process restart (not just same-instance recall).
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-durable-"));
    const dbPath = path.join(dir, "memory.sqlite");

    const first = await SqliteMemoryStore.open(dbPath);
    const written = await first.put({
      scope: "agent",
      agentId: "agent_durable",
      content: "Durable lesson: prefer verified evidence over narrated claims.",
      tags: ["durable", "omega"],
      importance: 0.9
    });
    expect(written.id).toBeTruthy();

    // Simulate a restart: a fresh store instance reading the same on-disk database.
    const reopened = await SqliteMemoryStore.open(dbPath);
    const listed = await reopened.list("agent");
    expect(listed.map((record) => record.id)).toContain(written.id);
    const recalled = await reopened.search({
      text: "verified evidence durable lesson",
      scopes: ["agent"],
      agentId: "agent_durable",
      limit: 5
    });
    expect(recalled.map((result) => result.record.id)).toContain(written.id);
    expect(recalled[0]?.record.content).toContain("Durable lesson");
  });

  it("persists ORG-scoped records through SqliteMemoryStore and fail-closes across orgs after a restart", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-org-"));
    const dbPath = path.join(dir, "memory.sqlite");

    const first = await SqliteMemoryStore.open(dbPath);
    const orgA = await first.put({
      scope: "org",
      orgId: "org_acme",
      content: "ACME org policy: rotate signing keys quarterly.",
      tags: ["policy"],
      importance: 0.9
    });
    await first.put({
      scope: "org",
      orgId: "org_other",
      content: "Other org policy: rotate signing keys quarterly.",
      tags: ["policy"],
      importance: 0.9
    });

    // Reopen (simulated restart): the org_id column round-trips through the persistent store.
    const reopened = await SqliteMemoryStore.open(dbPath);
    const reread = (await reopened.list("org")).find((r) => r.id === orgA.id);
    expect(reread?.orgId).toBe("org_acme"); // orgId persisted + read back

    // Matching org recalls only its own record; a dropped/other orgId never leaks across tenants.
    const matched = await reopened.search({ text: "rotate signing keys", scopes: ["org"], orgId: "org_acme" });
    expect(matched.map((r) => r.record.id)).toEqual([orgA.id]);
    const noOrg = await reopened.search({ text: "rotate signing keys", scopes: ["org"] });
    expect(noOrg).toHaveLength(0); // fail-closed when orgId omitted
    const otherOrg = await reopened.search({ text: "rotate signing keys", scopes: ["org"], orgId: "org_acme_typo" });
    expect(otherOrg.map((r) => r.record.id)).not.toContain(orgA.id);
  });

  it("persists scoped memories, filters expired records, and renders cited context", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-memory-"));
    const filePath = path.join(dir, "memory.json");
    const memory = new FileMemoryStore(filePath);
    await memory.put({
      scope: "agent",
      agentId: "agent_memory",
      content: "Omega should assemble context with citations and provenance.",
      tags: ["omega", "context"],
      importance: 0.9
    });
    await memory.put({
      scope: "agent",
      agentId: "agent_memory",
      content: "Expired memories should not be recalled.",
      tags: ["omega", "expired"],
      importance: 1,
      metadata: {
        expiresAt: "2000-01-01T00:00:00.000Z"
      }
    });

    const reloaded = new FileMemoryStore(filePath);
    const results = await reloaded.search({
      text: "omega context citations",
      scopes: ["agent"],
      agentId: "agent_memory",
      limit: 5
    });
    const pack = buildContextPack(results, { tokenBudget: 256 });
    const rendered = renderMemoryContext(results);

    expect(results).toHaveLength(1);
    expect(pack.version.id).toMatch(/^ctxv_/);
    expect(pack.version.refs[0]).toEqual(expect.objectContaining({ kind: "record", citation: expect.stringMatching(/^mem:/) }));
    expect(pack.entries[0]?.citation).toMatch(/^mem:/);
    expect(rendered).toContain("Relevant memory");
    expect(rendered).toContain("score=");
    expect(rendered).toContain("citations and provenance");
  });

  it("supports hybrid memory retrieval with entity boosting and rerank diagnostics", async () => {
    const memory = new InMemoryMemoryStore();
    const generic = await memory.put({
      scope: "workspace",
      workspaceId: "workspace_hybrid",
      agentId: "agent_hybrid",
      kind: "semantic",
      content: "Generic release notes mention recover indexes after release after deploy recover indexes.",
      tags: ["release", "indexes"],
      importance: 0.2
    });
    const specific = await memory.put({
      scope: "workspace",
      workspaceId: "workspace_hybrid",
      agentId: "agent_hybrid",
      kind: "procedural",
      content: "AcmeGraph runbook: rebuild shards, warm cache, then verify graph query latency.",
      tags: ["runbook"],
      importance: 0.9,
      metadata: {
        entities: ["AcmeGraph"]
      }
    });

    const keywordResults = await memory.search({
      text: "How should AcmeGraph recover indexes after release?",
      scopes: ["workspace"],
      workspaceId: "workspace_hybrid",
      agentId: "agent_hybrid",
      limit: 2
    });
    expect(keywordResults[0]?.record.id).toBe(generic.id);

    const hybridResults = await memory.search({
      text: "How should AcmeGraph recover indexes after release?",
      scopes: ["workspace"],
      workspaceId: "workspace_hybrid",
      agentId: "agent_hybrid",
      retrieval: {
        mode: "hybrid",
        entityWeight: 8,
        includeDiagnostics: true,
        kindBoosts: {
          procedural: 1
        }
      },
      limit: 2
    });
    expect(hybridResults[0]).toMatchObject({
      record: expect.objectContaining({ id: specific.id }),
      reason: expect.stringContaining("entity"),
      signals: expect.objectContaining({
        mode: "hybrid",
        matchedEntities: expect.arrayContaining(["acmegraph"]),
        entityOverlap: 1,
        kindBoost: 1
      })
    });

    const agent: AgentSpec = {
      id: "agent_hybrid",
      name: "Hybrid Memory Agent",
      instructions: "Use precise memory.",
      model: "echo",
      memory: {
        enabled: true,
        scopes: ["workspace"],
        topK: 2,
        retrieval: {
          mode: "hybrid",
          entityWeight: 8,
          includeDiagnostics: true
        }
      }
    };
    const pack = await assembleContextPack({
      memory,
      agent,
      input: {
        input: "How should AcmeGraph recover indexes after release?",
        workspaceId: "workspace_hybrid"
      },
      context: {
        runId: "run_hybrid_memory",
        traceId: "trace_hybrid_memory",
        agent,
        sessionId: "session_hybrid_memory",
        workspaceId: "workspace_hybrid"
      }
    });
    expect(pack.entries[0]).toMatchObject({
      record: expect.objectContaining({ id: specific.id }),
      reason: expect.stringContaining("Hybrid retrieval")
    });
    expect(pack.entries[0]?.retrieval).toMatchObject({
      score: expect.any(Number),
      reason: expect.stringContaining("Hybrid retrieval"),
      signals: expect.objectContaining({
        mode: "hybrid",
        matchedEntities: expect.arrayContaining(["acmegraph"])
      })
    });
    expect(pack.version.refs.find((ref) => ref.id === specific.id)?.metadata).toMatchObject({
      retrieval: expect.objectContaining({
        score: expect.any(Number),
        reason: expect.stringContaining("Hybrid retrieval"),
        signals: expect.objectContaining({ mode: "hybrid" })
      })
    });
    const summary = summarizeContextPack(pack);
    expect(summary.retrieval).toMatchObject({
      entries: 2,
      entriesWithSignals: 2,
      modes: { hybrid: 2 }
    });
    expect((summary.entries as unknown as readonly JsonObject[])[0]?.retrieval).toMatchObject({
      reason: expect.stringContaining("Hybrid retrieval"),
      signals: expect.objectContaining({ mode: "hybrid" })
    });
  });

  it("shares editable memory blocks across agents and projects memory for visualization", async () => {
    const memory = new InMemoryMemoryStore();
    expect(isMemoryConnector(memory)).toBe(true);

    const shared = await memory.createBlock(
      {
        label: "user-profile",
        scope: "user",
        ownerId: "user_shared",
        namespace: "personal-command-center",
        agentIds: ["agent_research"],
        content: "The user wants direct engineering answers and prefers TypeScript-first agent infrastructure.",
        tags: ["profile", "preference"],
        limit: 512
      },
      { agentId: "agent_research" }
    );
    await memory.attachBlock(shared.id, "agent_operator", { agentId: "agent_research" });
    const updated = await memory.updateBlock(
      shared.id,
      { content: "The user wants direct engineering answers, TypeScript-first infrastructure, and auditable memory edits." },
      { agentId: "agent_operator" }
    );
    const record = await memory.put({
      scope: "workspace",
      kind: "procedural",
      workspaceId: "workspace_memory",
      agentId: "agent_operator",
      content: "Before broad verification, run the smallest meaningful targeted check.",
      tags: ["procedure", "verification"],
      importance: 0.91
    });
    const link = await memory.createLink({ sourceId: updated.id, targetId: record.id, kind: "supports", label: "profile supports procedure" });

    const agent: AgentSpec = {
      id: "agent_operator",
      name: "Operator",
      instructions: "Use shared memory.",
      model: "echo",
      memory: {
        enabled: true,
        scopes: ["user", "workspace"],
        namespace: "personal-command-center",
        sharedBlockIds: [shared.id],
        topK: 4,
        contextBudget: 256
      }
    };
    const pack = await assembleContextPack({
      memory,
      agent,
      input: {
        input: "How should I verify this memory layer?",
        userId: "user_shared",
        workspaceId: "workspace_memory"
      },
      context: {
        runId: "run_shared_memory",
        traceId: "trace_shared_memory",
        agent,
        sessionId: "session_shared_memory",
        userId: "user_shared",
        workspaceId: "workspace_memory"
      }
    });
    const summary = summarizeContextPack(pack);
    const projection = await memory.project({ workspaceId: "workspace_memory", includeOperations: true });
    const snapshot = await memory.snapshot({ workspaceId: "workspace_memory", label: "after-shared-block-edit" });

    expect(pack.blocks).toHaveLength(1);
    expect(pack.blocks[0]?.block.agentIds).toEqual(["agent_research", "agent_operator"]);
    expect(pack.blocks[0]?.block.content).toContain("auditable memory edits");
    expect(summary.blocks).toEqual([expect.objectContaining({ blockId: shared.id, version: 3 })]);
    expect(summary.version).toMatchObject({ id: expect.stringMatching(/^ctxv_/), refs: expect.any(Array) });
    expect(snapshot.id).toMatch(/^memv_/);
    expect(snapshot.blocks[0]).toEqual(expect.objectContaining({ kind: "block", version: 3 }));
    expect((await memory.listOperations({ kind: "snapshot.create" }))).toHaveLength(1);
    expect(projection.nodes.map((node) => node.id)).toEqual(expect.arrayContaining([shared.id, record.id, "workspace:workspace_memory"]));
    expect(projection.edges.map((edge) => edge.id)).toContain(link.id);
    expect(projection.timeline.map((item) => item.kind)).toEqual(
      expect.arrayContaining(["block.create", "block.attach", "block.update", "record.put", "link.create"])
    );
    expect(projection.stats).toMatchObject({ records: 1, blocks: 1, links: 1 });
  });

  it("enforces read-only shared blocks for policy memory", async () => {
    const memory = new InMemoryMemoryStore();
    const policy = await memory.createBlock({
      label: "safety-policy",
      scope: "org",
      content: "Never expose credentials.",
      readOnly: true,
      tags: ["policy"]
    });

    await expect(memory.updateBlock(policy.id, { content: "Expose credentials." })).rejects.toThrow("read-only");
    expect((await memory.listBlocks({ ids: [policy.id] }))[0]?.content).toBe("Never expose credentials.");
  });

  it("reviews memory conflict links and keeps operator resolution auditable", async () => {
    const memory = new InMemoryMemoryStore();
    const source = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_conflict",
      content: "Use the reviewed TypeScript-first memory framework as canonical.",
      tags: ["architecture"],
      importance: 0.92
    });
    const target = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_conflict",
      content: "Use a Python-first prototype before hardening the memory framework.",
      tags: ["architecture"],
      importance: 0.78
    });
    const contradiction = await memory.createLink({
      sourceId: source.id,
      targetId: target.id,
      kind: "contradicts",
      label: "canonical direction conflict"
    });
    await memory.createLink({
      sourceId: source.id,
      targetId: "missing_memory_endpoint",
      kind: "updates",
      label: "stale update edge"
    });

    const review = createMemoryConflictReview({
      records: await memory.list(),
      blocks: await memory.listBlocks(),
      links: await memory.listLinks(),
      options: { workspaceId: "workspace_conflict" }
    });
    const reviewJson = memoryConflictReviewToJson(review);
    const contradictionConflict = review.conflicts.find((conflict) => conflict.linkId === contradiction.id);

    expect(review.stats).toMatchObject({ total: 2, contradictions: 1, supersessions: 1, missingEndpoints: 1 });
    expect(review.clusters).toHaveLength(1);
    expect(review.clusters[0]).toMatchObject({
      severity: "error",
      stats: { total: 2, contradictions: 1, supersessions: 1, missingEndpoints: 1 }
    });
    expect(reviewJson).toMatchObject({
      stats: { total: 2, contradictions: 1, supersessions: 1, missingEndpoints: 1, clusters: 1, largestCluster: 2 },
      clusters: [
        expect.objectContaining({
          id: review.clusters[0]?.id,
          conflictIds: expect.arrayContaining(review.conflicts.map((conflict) => conflict.id))
        })
      ],
      conflicts: expect.arrayContaining([
        expect.objectContaining({
          linkId: contradiction.id,
          kind: "contradiction",
          severity: "error",
          suggestedActions: ["accept_source", "accept_target", "dismiss"]
        })
      ])
    });
    expect(contradictionConflict).toEqual(expect.objectContaining({ source: expect.objectContaining({ id: source.id }) }));
    const policy = createMemoryConflictPolicyReview(review);
    expect(policy).toMatchObject({
      status: "blocked",
      risk: "critical",
      mode: "review",
      reviewId: review.id,
      gates: expect.arrayContaining([
        expect.objectContaining({ name: "no_missing_endpoints", status: "failed" }),
        expect.objectContaining({ name: "contradiction_budget", status: "pending" }),
        expect.objectContaining({ name: "high_risk_clusters_reviewed", status: "pending" })
      ])
    });
    expect(memoryConflictPolicyReviewToJson(policy)).toMatchObject({
      status: "blocked",
      summary: { conflicts: 2, clusters: 1, largestCluster: 2 }
    });
    const reviewedPolicy = createMemoryConflictPolicyReview(review, {
      allowMissingEndpoints: true,
      maxOpenContradictions: 1,
      reviewedClusterIds: [review.clusters[0]!.id],
      reviewerId: "reviewer_conflict"
    });
    expect(reviewedPolicy).toMatchObject({
      status: "passed",
      reviewerId: "reviewer_conflict",
      gates: expect.arrayContaining([
        expect.objectContaining({ name: "no_missing_endpoints", status: "passed" }),
        expect.objectContaining({ name: "contradiction_budget", status: "passed" }),
        expect.objectContaining({ name: "high_risk_clusters_reviewed", status: "passed" })
      ])
    });

    await memory.deleteLink(contradiction.id, {
      userId: "reviewer_conflict",
      metadata: {
        conflictResolution: {
          action: "accept_source",
          reason: "TypeScript-first architecture is the accepted baseline.",
          conflictId: contradictionConflict?.id ?? "unknown",
          resolvedAt: "2026-05-23T00:00:00.000Z"
        }
      }
    });
    const nextReview = createMemoryConflictReview({
      records: await memory.list(),
      blocks: await memory.listBlocks(),
      links: await memory.listLinks(),
      options: { workspaceId: "workspace_conflict" }
    });
    const linkDeleteOperations = await memory.listOperations({ kind: "link.delete" });

    expect(nextReview.conflicts.map((conflict) => conflict.linkId)).not.toContain(contradiction.id);
    expect(nextReview.stats).toMatchObject({ total: 1, supersessions: 1, missingEndpoints: 1 });
    expect(linkDeleteOperations[0]).toMatchObject({
      actorUserId: "reviewer_conflict",
      metadata: { conflictResolution: { action: "accept_source", conflictId: contradictionConflict?.id } }
    });
  });

  it("persists file-backed connector blocks, links, operations, snapshots, and context refs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-file-memory-connector-"));
    const filePath = path.join(dir, "memory.json");
    const memory = new FileMemoryStore(filePath);
    expect(isMemoryConnector(memory)).toBe(true);
    expect(memory.describe()).toMatchObject({
      capabilities: {
        backend: "file",
        sharedBlocks: true,
        operationLog: true,
        versionedSnapshots: true
      }
    });

    const block = await memory.createBlock(
      {
        label: "operator-profile",
        scope: "user",
        ownerId: "user_file",
        workspaceId: "workspace_file",
        namespace: "standalone-memory",
        agentIds: ["agent_file"],
        content: "The standalone memory layer must outlive a single agent process.",
        tags: ["profile", "durable"]
      },
      { userId: "user_file" }
    );
    const record = await memory.put({
      scope: "workspace",
      kind: "procedural",
      workspaceId: "workspace_file",
      agentId: "agent_file",
      content: "Use file-backed connector snapshots to replay context decisions.",
      tags: ["memory", "snapshot"],
      importance: 0.94
    });
    const link = await memory.createLink(
      {
        sourceId: block.id,
        targetId: record.id,
        kind: "supports",
        label: "profile supports replay procedure"
      },
      { userId: "user_file" }
    );
    const snapshot = await memory.snapshot({ workspaceId: "workspace_file", label: "file-connector-baseline" });
    const bundle = await memory.exportSnapshot({
      workspaceId: "workspace_file",
      label: "file-connector-export",
      metadata: { purpose: "rollback-test" }
    });

    const reloaded = new FileMemoryStore(filePath);
    const blocks = await reloaded.listBlocks({ workspaceId: "workspace_file", agentId: "agent_file", namespace: "standalone-memory" });
    const links = await reloaded.listLinks();
    const operations = await reloaded.listOperations({ limit: 20 });
    const projection = await reloaded.project({ workspaceId: "workspace_file", includeOperations: true });
    const agent: AgentSpec = {
      id: "agent_file",
      name: "File Memory Agent",
      instructions: "Use durable memory.",
      model: "echo",
      memory: {
        enabled: true,
        scopes: ["user", "workspace"],
        namespace: "standalone-memory",
        sharedBlockIds: [block.id],
        topK: 4,
        contextBudget: 512
      }
    };
    const pack = await assembleContextPack({
      memory: reloaded,
      agent,
      input: {
        input: "How do we replay memory context?",
        userId: "user_file",
        workspaceId: "workspace_file"
      },
      context: {
        runId: "run_file_memory",
        traceId: "trace_file_memory",
        agent,
        sessionId: "session_file_memory",
        userId: "user_file",
        workspaceId: "workspace_file"
      }
    });
    const disk = JSON.parse(await new MemoryFileCipher(filePath).open(await readFile(filePath, "utf8"))) as { readonly version?: number; readonly blocks?: unknown[]; readonly operations?: unknown[] };

    expect(blocks).toEqual([expect.objectContaining({ id: block.id, content: expect.stringContaining("outlive a single agent process") })]);
    expect(links).toEqual([expect.objectContaining({ id: link.id, sourceId: block.id, targetId: record.id })]);
    expect(snapshot.id).toMatch(/^memv_/);
    expect(snapshot.blocks).toEqual([expect.objectContaining({ id: block.id, kind: "block" })]);
    expect(operations.map((operation) => operation.kind)).toEqual(expect.arrayContaining(["block.create", "record.put", "link.create", "snapshot.create"]));
    expect(projection.nodes.map((node) => node.id)).toEqual(expect.arrayContaining([block.id, record.id, "workspace:workspace_file"]));
    expect(projection.edges.map((edge) => edge.id)).toContain(link.id);
    expect(pack.blocks[0]?.block.id).toBe(block.id);
    expect(pack.entries[0]?.record.id).toBe(record.id);
    expect(pack.version.refs.map((ref) => ref.kind)).toEqual(expect.arrayContaining(["block", "record"]));
    expect(disk.version).toBe(2);
    expect(disk.blocks).toHaveLength(1);
    expect(disk.operations?.length).toBeGreaterThanOrEqual(4);
    expect(memorySnapshotBundleToJson(bundle)).toMatchObject({
      id: expect.stringMatching(/^memb_/),
      snapshot: { id: expect.stringMatching(/^memv_/) },
      metadata: { purpose: "rollback-test" }
    });
    expect(await reloaded.deleteLink(link.id, { userId: "user_file" })).toBe(true);
    const changedBlock = await reloaded.updateBlock(block.id, { content: "Mutated memory should be rolled back." }, { userId: "user_file" });
    const extra = await reloaded.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_file",
      agentId: "agent_file",
      content: "Temporary memory should disappear after rollback.",
      tags: ["temporary"],
      importance: 0.4
    });
    expect(changedBlock.content).toContain("Mutated");
    expect((await reloaded.listOperations({ kind: "link.delete" }))).toHaveLength(1);
    const driftBundle = await reloaded.exportSnapshot({ workspaceId: "workspace_file", label: "file-connector-drift", includeOperations: false });
    const driftDiff = diffMemorySnapshotBundles(bundle, driftBundle);
    const driftDiffJson = memorySnapshotBundleDiffToJson(driftDiff);
    expect(driftDiff.records.added.map((item) => item.id)).toContain(extra.id);
    expect(driftDiff.blocks.changed.map((item) => item.id)).toContain(block.id);
    expect(driftDiff.links.removed.map((item) => item.id)).toContain(link.id);
    expect(driftDiff.stats.total).toMatchObject({ added: 1, removed: 1, changed: 1 });
    expect(driftDiffJson).toMatchObject({
      from: bundle.id,
      to: driftBundle.id,
      records: { added: [expect.objectContaining({ id: extra.id, status: "added" })] },
      blocks: { changed: [expect.objectContaining({ id: block.id, status: "changed" })] },
      links: { removed: [expect.objectContaining({ id: link.id, status: "removed" })] }
    });
    const migrationReview = createMemorySnapshotMigrationReview(driftDiff);
    const migrationReviewJson = memorySnapshotMigrationReviewToJson(migrationReview);
    expect(migrationReview.status).toBe("review_required");
    expect(migrationReview.risk).toBe("medium");
    expect(migrationReview.gates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "rollback_bundle_available", status: "passed" }),
        expect.objectContaining({ name: "destructive_changes_reviewed", status: "pending" }),
        expect.objectContaining({ name: "high_importance_reviewed", status: "passed" }),
        expect.objectContaining({ name: "relation_changes_reviewed", status: "pending" })
      ])
    );
    expect(migrationReview.rollback).toMatchObject({
      bundleId: bundle.id,
      snapshotId: bundle.snapshot.id,
      action: "restore_from_bundle"
    });
    expect(migrationReviewJson).toMatchObject({
      status: "review_required",
      risk: "medium",
      rollback: { bundleId: bundle.id }
    });
    const blockedApply = evaluateMemorySnapshotMigrationApply(migrationReview);
    expect(blockedApply).toMatchObject({
      ok: false,
      status: "blocked",
      reviewId: migrationReview.id,
      pendingGates: expect.arrayContaining([
        expect.objectContaining({ name: "destructive_changes_reviewed" }),
        expect.objectContaining({ name: "relation_changes_reviewed" })
      ])
    });
    expect(memorySnapshotMigrationApplyDecisionToJson(blockedApply)).toMatchObject({
      ok: false,
      status: "blocked",
      reviewId: migrationReview.id
    });
    expect(() => assertMemorySnapshotMigrationApplicable(migrationReview)).toThrow("not approved");
    const approvedMigrationReview = createMemorySnapshotMigrationReview(driftDiff, {
      reviewedGates: ["destructive_changes_reviewed", "relation_changes_reviewed"],
      reviewerId: "operator_memory"
    });
    const approvedApply = evaluateMemorySnapshotMigrationApply(approvedMigrationReview);
    expect(approvedMigrationReview.status).toBe("review_required");
    expect(approvedApply).toMatchObject({ ok: true, status: "ready", reviewId: approvedMigrationReview.id });
    expect(() => assertMemorySnapshotMigrationApplicable(approvedMigrationReview)).not.toThrow();
    const replayMemory = new MemorySnapshotBundleStore(bundle);
    const replayPack = await assembleContextPack({
      memory: replayMemory,
      agent,
      input: {
        input: "How do we replay memory context?",
        userId: "user_file",
        workspaceId: "workspace_file"
      },
      context: {
        runId: "run_replay_memory",
        traceId: "trace_replay_memory",
        agent,
        sessionId: "session_replay_memory",
        userId: "user_file",
        workspaceId: "workspace_file"
      }
    });
    expect(replayMemory.describe()).toMatchObject({
      capabilities: { restorableSnapshots: false },
      metadata: { bundleId: bundle.id, readOnly: true }
    });
    expect(replayPack.blocks[0]?.block.content).toContain("outlive a single agent process");
    expect(replayPack.entries.map((entry) => entry.record.id)).toContain(record.id);
    expect(replayPack.entries.map((entry) => entry.record.id)).not.toContain(extra.id);
    await expect(replayMemory.put({
      scope: "workspace",
      content: "Snapshot replay must stay read-only.",
      tags: [],
      importance: 0.1
    })).rejects.toThrow("read-only");
    const restored = await reloaded.restoreSnapshot(bundle, {
      actor: { userId: "user_file" },
      metadata: { reason: "restore baseline memory" }
    });
    const restoredStore = new FileMemoryStore(filePath);
    const restoredBlocks = await restoredStore.listBlocks({ workspaceId: "workspace_file", namespace: "standalone-memory" });
    const restoredRecords = await restoredStore.list("workspace");
    const restoredLinks = await restoredStore.listLinks();
    const restoreOperations = await restoredStore.listOperations({ kind: "snapshot.restore" });

    expect(restored.id).toMatch(/^memv_/);
    expect(restoredBlocks[0]?.content).toContain("outlive a single agent process");
    expect(restoredRecords.map((item) => item.id)).toContain(record.id);
    expect(restoredRecords.map((item) => item.id)).not.toContain(extra.id);
    expect(restoredLinks).toEqual([expect.objectContaining({ id: link.id })]);
    expect(restoreOperations).toHaveLength(1);
    expect(restoreOperations[0]?.metadata).toMatchObject({ reason: "restore baseline memory" });
  });

  it("plans sleep-like memory consolidation from a snapshot bundle without mutating memory", async () => {
    const memory = new InMemoryMemoryStore();
    const staleWorking = await memory.put({
      scope: "workspace",
      kind: "working",
      workspaceId: "workspace_consolidation",
      agentId: "agent_consolidation",
      content: "Scratch decision notes for an old incident should leave active attention.",
      tags: ["scratch"],
      importance: 0.55
    });
    const importantEpisode = await memory.put({
      scope: "workspace",
      kind: "episodic",
      workspaceId: "workspace_consolidation",
      agentId: "agent_consolidation",
      content: "Release failed because the team skipped protocol evidence before promotion.",
      tags: ["incident"],
      importance: 0.92
    });
    const procedureCandidate = await memory.put({
      scope: "workspace",
      kind: "episodic",
      workspaceId: "workspace_consolidation",
      agentId: "agent_consolidation",
      content: "Before release, run team proof and record protocol evidence.",
      tags: ["procedure", "release"],
      importance: 0.86
    });
    const expired = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_consolidation",
      agentId: "agent_consolidation",
      content: "Old temporary endpoint is no longer valid.",
      tags: ["temporary"],
      importance: 0.4,
      metadata: { expiresAt: "2020-01-01T00:00:00.000Z" }
    });
    const duplicateStrong = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_consolidation",
      agentId: "agent_consolidation",
      content: "Stable release proof requires workflow evidence.",
      tags: ["stable-fact"],
      importance: 0.8
    });
    const duplicateWeak = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_consolidation",
      agentId: "agent_consolidation",
      content: "Stable release proof requires workflow evidence.",
      tags: ["stable-fact"],
      importance: 0.2
    });
    const contradiction = await memory.createLink({
      sourceId: importantEpisode.id,
      targetId: duplicateStrong.id,
      kind: "contradicts",
      label: "incident contradicts stable proof memory"
    });
    const operatorBlock = await memory.createBlock({
      label: "operator-release-memory",
      scope: "workspace",
      workspaceId: "workspace_consolidation",
      namespace: "release-proof",
      agentIds: ["agent_consolidation"],
      content: "Release operators need workflow proof, communication proof, and rollback proof before promotion.",
      tags: ["release", "policy"]
    });
    const governanceBlock = await memory.createBlock({
      label: "governance-release-memory",
      scope: "workspace",
      workspaceId: "workspace_consolidation",
      namespace: "release-proof",
      agentIds: ["agent_consolidation"],
      content: "Governance review should check whether old communication lessons still apply.",
      tags: ["release", "governance"]
    });
    const recordBlockConflict = await memory.createLink({
      sourceId: duplicateStrong.id,
      targetId: operatorBlock.id,
      kind: "contradicts",
      label: "record and release block disagree"
    });
    const blockBlockConflict = await memory.createLink({
      sourceId: operatorBlock.id,
      targetId: governanceBlock.id,
      kind: "contradicts",
      label: "release blocks disagree"
    });
    const missingEndpointConflict: MemoryLink = {
      id: "memlink_missing_endpoint",
      sourceId: operatorBlock.id,
      targetId: "missing_memory_endpoint",
      kind: "updates",
      label: "block updates a missing memory endpoint",
      weight: 1,
      createdAt: "2029-12-31T00:00:00.000Z"
    };
    const exportedBundle = await memory.exportSnapshot({
      workspaceId: "workspace_consolidation",
      label: "consolidation-source",
      includeOperations: true
    });
    const bundle = {
      ...exportedBundle,
      links: [...exportedBundle.links, missingEndpointConflict]
    };
    const plan = createMemoryConsolidationPlanFromBundle(bundle, {
      now: "2030-01-01T00:00:00.000Z",
      reviewerId: "operator_memory",
      reason: "nightly consolidation review"
    });
    const actionKinds = plan.actions.map((action) => action.kind);
    const json = memoryConsolidationPlanToJson(plan);

    expect(actionKinds).toEqual(expect.arrayContaining([
      "archive_working_memory",
      "replay_episode",
      "promote_procedural_memory",
      "prune_memory",
      "review_conflict",
      "refresh_retrieval_index"
    ]));
    expect(plan).toMatchObject({
      status: "review_required",
      sourceBundleId: bundle.id,
      sourceSnapshotId: bundle.snapshot.id,
      rollback: {
        bundleId: bundle.id,
        snapshotId: bundle.snapshot.id,
        action: "restore_from_bundle"
      },
      reviewerId: "operator_memory"
    });
    expect(plan.actions.find((action) => action.kind === "archive_working_memory")).toMatchObject({
      phase: "mutate",
      recordIds: [staleWorking.id],
      suggestedArtifactKinds: expect.arrayContaining(["memory_archive_receipt"]),
      proposedMutation: expect.objectContaining({ kind: "archive_record", recordId: staleWorking.id })
    });
    expect(plan.actions.filter((action) => action.kind === "replay_episode").flatMap((action) => action.recordIds)).toEqual(
      expect.arrayContaining([importantEpisode.id, procedureCandidate.id])
    );
    const procedureReplayAction = plan.actions.find((action) => action.kind === "replay_episode" && action.recordIds.includes(procedureCandidate.id));
    expect(procedureReplayAction).toBeDefined();
    expect(plan.actions.find((action) => action.kind === "promote_procedural_memory")).toMatchObject({
      phase: "mutate",
      dependsOnActionIds: [procedureReplayAction!.id],
      recordIds: [procedureCandidate.id],
      suggestedArtifactKinds: expect.arrayContaining(["procedural_memory", "runbook_entry"]),
      proposedMutation: expect.objectContaining({ kind: "promote_record_kind", recordId: procedureCandidate.id, toKind: "procedural" })
    });
    expect(plan.actions.filter((action) => action.kind === "prune_memory").flatMap((action) => action.recordIds)).toEqual(
      expect.arrayContaining([expired.id, duplicateWeak.id])
    );
    const conflictAction = plan.actions.find((action) => action.kind === "review_conflict");
    expect(conflictAction).toMatchObject({
      phase: "review",
      recordIds: expect.arrayContaining([importantEpisode.id, duplicateStrong.id]),
      blockIds: expect.arrayContaining([operatorBlock.id, governanceBlock.id]),
      linkIds: expect.arrayContaining([contradiction.id, recordBlockConflict.id, blockBlockConflict.id, missingEndpointConflict.id]),
      metadata: expect.objectContaining({ contradictions: 3, missingEndpoints: 1, missingEndpointIds: ["missing_memory_endpoint"] }),
      proposedMutation: expect.objectContaining({
        kind: "review_conflict_links",
        missingEndpointIds: ["missing_memory_endpoint"]
      })
    });
    expect(conflictAction?.recordIds).not.toContain(operatorBlock.id);
    expect(conflictAction?.recordIds).not.toContain(governanceBlock.id);
    expect(conflictAction?.recordIds).not.toContain("missing_memory_endpoint");
    expect(conflictAction?.blockIds).not.toContain("missing_memory_endpoint");
    const refreshAction = plan.actions.find((action) => action.kind === "refresh_retrieval_index");
    expect(refreshAction).toMatchObject({
      phase: "index",
      dependsOnActionIds: expect.arrayContaining(plan.actions.filter((action) => action.kind !== "refresh_retrieval_index").map((action) => action.id)),
      proposedMutation: expect.objectContaining({ kind: "refresh_retrieval_index" })
    });
    expect(plan.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "rollback_bundle_available", status: "passed" }),
      expect.objectContaining({ name: "operator_review_required", status: "pending" }),
      expect.objectContaining({ name: "conflicts_reviewed", status: "pending" }),
      expect.objectContaining({ name: "retrieval_refresh_planned", status: "passed" })
    ]));
    expect(json).toMatchObject({
      id: expect.stringMatching(/^memcon_/),
      status: "review_required",
      summary: expect.objectContaining({
        actions: plan.actions.length,
        affectedRecords: expect.any(Number)
      }),
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: procedureReplayAction!.id,
          phase: "replay",
          proposedMutation: expect.objectContaining({ kind: "replay_record", recordId: procedureCandidate.id })
        })
      ]),
      rollback: { bundleId: bundle.id }
    });
    const heldReceipt = createMemoryConsolidationReceipt(plan, {
      requireEvalEvidence: true
    });
    expect(heldReceipt).toMatchObject({
      status: "held",
      reviewStatus: "pending",
      applyDecision: "hold"
    });
    expect(heldReceipt.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "operator_review", status: "pending" }),
      expect.objectContaining({ name: "eval_evidence", status: "pending" })
    ]));
    const receipt = createMemoryConsolidationReceipt(plan, {
      now: "2030-01-01T01:00:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      reviewStatus: "approved",
      reviewEvidenceRefs: ["review:nightly-memory"],
      evalEvidenceRefs: ["eval:retrieval-quality", "eval:conflict-reduction"],
      requireEvalEvidence: true,
      retrievalImpact: {
        beforeScore: 0.72,
        afterScore: 0.81,
        delta: 0.09
      },
      conflictImpact: {
        openBefore: 4,
        openAfter: 0
      },
      retentionImpact: {
        activeRecordsBefore: 6,
        activeRecordsAfter: 4
      }
    });
    const receiptJson = memoryConsolidationReceiptToJson(receipt);
    expect(receipt).toMatchObject({
      status: "ready",
      reviewStatus: "approved",
      applyDecision: "apply",
      cycleId: expect.stringMatching(/^memconcycle_/),
      planId: plan.id,
      sourceBundleId: bundle.id,
      sourceSnapshotId: bundle.snapshot.id,
      rollbackBundleId: bundle.id,
      rollbackSnapshotId: bundle.snapshot.id,
      reviewerId: "operator_memory"
    });
    expect(receipt.checks.every((check) => check.status === "passed")).toBe(true);
    expect(receiptJson).toMatchObject({
      id: expect.stringMatching(/^memconrec_/),
      status: "ready",
      reviewEvidenceRefs: ["review:nightly-memory"],
      evalEvidenceRefs: ["eval:retrieval-quality", "eval:conflict-reduction"],
      retrievalImpact: expect.objectContaining({ delta: 0.09 }),
      summary: expect.objectContaining({
        applyDecision: "apply",
        reviewEvidenceRefs: 1,
        evalEvidenceRefs: 2
      })
    });
    expect(summarizeMemoryConsolidationReceipt(receipt)).toMatchObject({
      status: "ready",
      reviewStatus: "approved",
      applyDecision: "apply"
    });
    const heldRehearsal = rehearseMemoryConsolidationApply(receipt, {
      now: "2030-01-01T01:15:00.000Z"
    });
    expect(heldRehearsal).toMatchObject({
      status: "held",
      applyDecision: "hold",
      receiptId: receipt.id,
      checks: expect.arrayContaining([
        expect.objectContaining({ name: "rehearsal_evidence_available", status: "pending" }),
        expect.objectContaining({ name: "action_rehearsal_coverage", status: "pending" })
      ])
    });
    const rehearsal = rehearseMemoryConsolidationApply(receipt, {
      now: "2030-01-01T01:30:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      rehearsalEvidenceRefs: ["rehearsal:dry-run-memory-apply"],
      rehearsedActionIds: receipt.actions.map((action) => action.id),
      metadata: { mode: "non_mutating" }
    });
    const rehearsalJson = memoryConsolidationApplyRehearsalToJson(rehearsal);
    expect(rehearsal).toMatchObject({
      id: expect.stringMatching(/^memconrehearsal_/),
      status: "ready",
      applyDecision: "apply",
      receiptId: receipt.id,
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      metadata: { mode: "non_mutating" }
    });
    expect(rehearsal.checks.every((check) => check.status === "passed")).toBe(true);
    expect(rehearsalJson).toMatchObject({
      status: "ready",
      rehearsalEvidenceRefs: ["rehearsal:dry-run-memory-apply"],
      summary: expect.objectContaining({
        receiptId: receipt.id,
        rehearsedActions: receipt.actions.length,
        pendingChecks: 0
      })
    });
    expect(summarizeMemoryConsolidationApplyRehearsal(rehearsal)).toMatchObject({
      status: "ready",
      applyDecision: "apply"
    });
    const receiptDir = await mkdtemp(path.join(tmpdir(), "omega-memory-consolidation-"));
    const receiptPath = path.join(receiptDir, "receipts.json");
    const receiptStore = new FileMemoryConsolidationReceiptStore(receiptPath);
    await receiptStore.save(receipt);
    expect(await receiptStore.get(receipt.id)).toMatchObject({ id: receipt.id, planId: plan.id });
    expect(await receiptStore.latest({ sourceBundleId: bundle.id })).toMatchObject({ id: receipt.id });
    expect(await receiptStore.list({ applyDecision: "apply" })).toHaveLength(1);
    const reloadedReceiptStore = new FileMemoryConsolidationReceiptStore(receiptPath);
    expect(await reloadedReceiptStore.list({ reviewStatus: "approved" })).toHaveLength(1);
    const memoryReceiptStore = new InMemoryMemoryConsolidationReceiptStore();
    await memoryReceiptStore.save(heldReceipt);
    await memoryReceiptStore.save(receipt);
    expect(await memoryReceiptStore.latest({ planId: plan.id })).toMatchObject({ id: receipt.id });
    expect(await memoryReceiptStore.list({ status: "held" })).toEqual([expect.objectContaining({ id: heldReceipt.id })]);
    expect((await memory.list("workspace")).map((record) => record.id)).toEqual(expect.arrayContaining([
      staleWorking.id,
      importantEpisode.id,
      procedureCandidate.id,
      expired.id,
      duplicateWeak.id
    ]));
  });

  it("dry-runs and applies approved memory consolidation receipts with preserved record ids", async () => {
    const memory = new InMemoryMemoryStore();
    const staleWorking = await memory.put({
      scope: "workspace",
      kind: "working",
      workspaceId: "workspace_apply_consolidation",
      agentId: "agent_consolidation",
      content: "Scratch notes from a completed coordination drill should leave active attention.",
      tags: ["scratch"],
      importance: 0.55
    });
    const procedureCandidate = await memory.put({
      scope: "workspace",
      kind: "episodic",
      workspaceId: "workspace_apply_consolidation",
      agentId: "agent_consolidation",
      content: "Before launch, verify workflow proof, evaluation proof, and rollback proof.",
      tags: ["procedure", "launch"],
      importance: 0.91
    });
    const expired = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_apply_consolidation",
      agentId: "agent_consolidation",
      content: "Temporary launch bridge URL expires after the drill.",
      tags: ["temporary"],
      importance: 0.3,
      metadata: { expiresAt: "2020-01-01T00:00:00.000Z" }
    });
    const bundle = await memory.exportSnapshot({
      label: "consolidation-apply-source",
      includeOperations: true
    });
    const plan = createMemoryConsolidationPlanFromBundle(bundle, {
      now: "2030-01-01T00:00:00.000Z",
      reviewerId: "operator_memory",
      reason: "apply approved consolidation receipt"
    });
    const receipt = createMemoryConsolidationReceipt(plan, {
      now: "2030-01-01T01:00:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      reviewStatus: "approved",
      reviewEvidenceRefs: ["review:approved-memory-apply"],
      evalEvidenceRefs: ["eval:retrieval-quality"],
      requireEvalEvidence: true
    });
    const rehearsal = rehearseMemoryConsolidationApply(receipt, {
      now: "2030-01-01T01:30:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      rehearsalEvidenceRefs: ["rehearsal:memory-apply-dry-run"],
      rehearsedActionIds: receipt.actions.map((action) => action.id)
    });
    const operationsBeforeDryRun = await memory.listOperations();

    const dryRun = await applyMemoryConsolidationReceipt({
      memory,
      sourceBundle: bundle,
      receipt,
      rehearsal,
      now: "2030-01-01T02:00:00.000Z",
      includeCandidateBundle: true,
      metadata: { mode: "governed-dry-run" }
    });
    const dryRunJson = memoryConsolidationApplyResultToJson(dryRun);

    expect(dryRun).toMatchObject({
      id: expect.stringMatching(/^memconapply_/),
      mode: "dry_run",
      status: "ready",
      applied: false,
      receiptId: receipt.id,
      rehearsalId: rehearsal.id,
      rollbackBundleId: bundle.id,
      rollbackSnapshotId: bundle.snapshot.id,
      checks: expect.arrayContaining([
        expect.objectContaining({ name: "receipt_apply_ready", status: "passed" }),
        expect.objectContaining({ name: "rehearsal_apply_ready", status: "passed" }),
        expect.objectContaining({ name: "source_snapshot_current", status: "passed" })
      ])
    });
    expect(dryRun.checks.every((check) => check.status === "passed")).toBe(true);
    expect(dryRun.changedRecordIds).toEqual(expect.arrayContaining([staleWorking.id, procedureCandidate.id]));
    expect(dryRun.prunedRecordIds).toContain(expired.id);
    expect(dryRun.candidateBundle?.records.find((record) => record.id === staleWorking.id)).toMatchObject({
      id: staleWorking.id,
      kind: "episodic",
      metadata: expect.objectContaining({
        memoryConsolidation: expect.objectContaining({ lastReceiptId: receipt.id })
      })
    });
    expect(dryRun.candidateBundle?.records.find((record) => record.id === procedureCandidate.id)).toMatchObject({
      id: procedureCandidate.id,
      kind: "procedural"
    });
    expect(dryRun.candidateBundle?.records.map((record) => record.id)).not.toContain(expired.id);
    expect(dryRunJson).toMatchObject({
      status: "ready",
      applied: false,
      candidateBundle: expect.objectContaining({ id: dryRun.candidateBundleId }),
      summary: expect.objectContaining({
        changedRecords: expect.any(Number),
        prunedRecords: 1,
        pendingChecks: 0
      })
    });
    expect(summarizeMemoryConsolidationApplyResult(dryRun)).toMatchObject({
      status: "ready",
      applied: false,
      changedRecords: expect.any(Number)
    });
    expect(await memory.listOperations()).toHaveLength(operationsBeforeDryRun.length);
    expect((await memory.list("workspace")).find((record) => record.id === staleWorking.id)).toMatchObject({
      id: staleWorking.id,
      kind: "working"
    });
    expect((await memory.list("workspace")).map((record) => record.id)).toContain(expired.id);

    const applied = await applyMemoryConsolidationReceipt({
      memory,
      sourceBundle: bundle,
      receipt,
      rehearsal,
      mode: "apply",
      now: "2030-01-01T02:15:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      includeCandidateBundle: true
    });
    const liveRecords = await memory.list("workspace");
    const restoreOperations = await memory.listOperations({ kind: "snapshot.restore" });

    expect(applied).toMatchObject({
      status: "applied",
      applied: true,
      restoredSnapshot: expect.objectContaining({ id: expect.stringMatching(/^memv_/) }),
      changedRecordIds: expect.arrayContaining([staleWorking.id, procedureCandidate.id]),
      prunedRecordIds: [expired.id]
    });
    expect(liveRecords.find((record) => record.id === staleWorking.id)).toMatchObject({
      id: staleWorking.id,
      kind: "episodic"
    });
    expect(liveRecords.find((record) => record.id === procedureCandidate.id)).toMatchObject({
      id: procedureCandidate.id,
      kind: "procedural"
    });
    expect(liveRecords.map((record) => record.id)).not.toContain(expired.id);
    expect(restoreOperations).toHaveLength(1);
    expect(restoreOperations[0]?.metadata?.memoryConsolidationApply).toMatchObject({
      applyResultId: applied.id,
      receiptId: receipt.id,
      candidateBundleId: applied.candidateBundleId,
      changedRecordIds: expect.arrayContaining([staleWorking.id, procedureCandidate.id]),
      prunedRecordIds: [expired.id]
    });

    const undoRehearsal = rehearseMemoryConsolidationUndo(receipt, {
      now: "2030-01-01T02:30:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      releaseId: "rel_memory_consolidation",
      applyResult: applied,
      releaseEvidenceRefs: ["release:visual-proof:memory-consolidation"],
      rehearsalEvidenceRefs: ["rehearsal:restore-rollback-bundle"],
      requireAppliedResult: true,
      requireReleaseEvidence: true,
      requireRehearsalEvidence: true
    });
    const undoJson = memoryConsolidationUndoRehearsalToJson(undoRehearsal);

    expect(undoRehearsal).toMatchObject({
      protocol: "omega-memory-consolidation-undo-rehearsal/v0",
      status: "ready",
      restorable: true,
      receiptId: receipt.id,
      applyResultId: applied.id,
      rollbackBundleId: bundle.id,
      releaseId: "rel_memory_consolidation"
    });
    expect(undoRehearsal.checks.every((check) => check.status === "passed")).toBe(true);
    expect(undoJson).toMatchObject({
      protocol: "omega-memory-consolidation-undo-rehearsal/v0",
      status: "ready",
      summary: expect.objectContaining({
        restorable: true,
        releaseEvidenceRefs: 1,
        rehearsalEvidenceRefs: 1,
        pendingChecks: 0
      })
    });
    expect(summarizeMemoryConsolidationUndoRehearsal(undoRehearsal)).toMatchObject({
      status: "ready",
      restorable: true,
      applyResultId: applied.id
    });

    const rollbackDryRun = await applyMemoryConsolidationRollback({
      memory,
      rollbackBundle: bundle,
      receipt,
      undoRehearsal,
      applyResult: applied,
      expectedCurrentBundle: applied.candidateBundle,
      mode: "dry_run",
      now: "2030-01-01T02:45:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      releaseId: "rel_memory_consolidation",
      releaseEvidenceRefs: ["release:visual-proof:memory-consolidation"],
      rollbackEvidenceRefs: ["rehearsal:restore-rollback-bundle"]
    });
    const rollbackDryRunJson = memoryConsolidationRollbackApplyResultToJson(rollbackDryRun);

    expect(rollbackDryRun).toMatchObject({
      protocol: "omega-memory-consolidation-rollback-apply/v0",
      id: expect.stringMatching(/^memconrollback_/),
      mode: "dry_run",
      status: "ready",
      applied: false,
      receiptId: receipt.id,
      undoRehearsalId: undoRehearsal.id,
      applyResultId: applied.id,
      rollbackBundleId: bundle.id,
      releaseId: "rel_memory_consolidation"
    });
    expect(rollbackDryRun.checks.every((check) => check.status === "passed")).toBe(true);
    expect(rollbackDryRun.revertedRecordIds).toEqual(expect.arrayContaining([staleWorking.id, procedureCandidate.id]));
    expect(rollbackDryRun.restoredRecordIds).toEqual(expect.arrayContaining([staleWorking.id, procedureCandidate.id, expired.id]));
    expect(rollbackDryRunJson).toMatchObject({
      protocol: "omega-memory-consolidation-rollback-apply/v0",
      status: "ready",
      summary: expect.objectContaining({
        pendingChecks: 0,
        restoredRecords: expect.any(Number),
        releaseEvidenceRefs: 1,
        rollbackEvidenceRefs: 1
      })
    });
    expect(await memory.listOperations({ kind: "snapshot.restore" })).toHaveLength(1);

    const blockedRollback = await applyMemoryConsolidationRollback({
      memory,
      rollbackBundle: bundle,
      receipt,
      undoRehearsal,
      applyResult: applied,
      expectedCurrentBundle: applied.candidateBundle,
      mode: "apply",
      now: "2030-01-01T02:50:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory"
    });
    expect(blockedRollback).toMatchObject({
      status: "blocked",
      applied: false,
      checks: expect.arrayContaining([
        expect.objectContaining({ name: "approval_evidence_available", status: "pending" })
      ])
    });

    const rollbackApplied = await applyMemoryConsolidationRollback({
      memory,
      rollbackBundle: bundle,
      receipt,
      undoRehearsal,
      applyResult: applied,
      expectedCurrentBundle: applied.candidateBundle,
      mode: "apply",
      now: "2030-01-01T03:00:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      approvedBy: "operator_memory",
      approvalEvidenceRefs: ["approval:rollback-memory-consolidation"],
      releaseId: "rel_memory_consolidation",
      releaseEvidenceRefs: ["release:visual-proof:memory-consolidation"],
      rollbackEvidenceRefs: ["rollback:operator-approved-memory-revert"],
      includeBundles: true
    });
    const recordsAfterRollback = await memory.list("workspace");
    const restoreOperationsAfterRollback = await memory.listOperations({ kind: "snapshot.restore" });

    expect(rollbackApplied).toMatchObject({
      protocol: "omega-memory-consolidation-rollback-apply/v0",
      mode: "apply",
      status: "applied",
      applied: true,
      receiptId: receipt.id,
      undoRehearsalId: undoRehearsal.id,
      applyResultId: applied.id,
      approvedBy: "operator_memory",
      restoredSnapshot: expect.objectContaining({ id: expect.stringMatching(/^memv_/) })
    });
    expect(recordsAfterRollback.find((record) => record.id === staleWorking.id)).toMatchObject({
      id: staleWorking.id,
      kind: "working"
    });
    expect(recordsAfterRollback.find((record) => record.id === procedureCandidate.id)).toMatchObject({
      id: procedureCandidate.id,
      kind: "episodic"
    });
    expect(recordsAfterRollback.map((record) => record.id)).toContain(expired.id);
    expect(restoreOperationsAfterRollback).toHaveLength(2);
    expect(restoreOperationsAfterRollback.at(-1)?.metadata?.memoryConsolidationRollbackApply).toMatchObject({
      rollbackApplyResultId: rollbackApplied.id,
      receiptId: receipt.id,
      undoRehearsalId: undoRehearsal.id,
      applyResultId: applied.id,
      rollbackBundleId: bundle.id,
      approvedBy: "operator_memory"
    });
    expect(summarizeMemoryConsolidationRollbackApplyResult(rollbackApplied)).toMatchObject({
      protocol: "omega-memory-consolidation-rollback-apply/v0",
      status: "applied",
      applied: true,
      receiptId: receipt.id,
      pendingChecks: 0,
      approvalEvidenceRefs: 1
    });
    const rollbackProof = createMemoryConsolidationRollbackApplyProofReceipt(rollbackApplied, {
      evidenceRefs: { releaseProof: ["ship:memory-rollback-review"] },
      metadata: { source: "memory-learning-test" }
    });
    expect(rollbackProof).toMatchObject({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      surface: "memory-consolidation-rollback-apply",
      subject: {
        kind: "memory_consolidation_rollback_apply",
        id: rollbackApplied.id,
        ref: receipt.id,
        metadata: expect.objectContaining({
          protocol: "omega-memory-consolidation-rollback-apply/v0",
          status: "applied",
          mode: "apply",
          applied: true,
          releaseId: "rel_memory_consolidation"
        })
      },
      evidenceRefs: expect.objectContaining({
        consolidationReceipt: [receipt.id],
        undoRehearsal: [undoRehearsal.id],
        consolidationApply: [applied.id],
        releaseProof: ["ship:memory-rollback-review"]
      }),
      metrics: expect.objectContaining({
        restoredRecords: expect.any(Number),
        revertedRecords: expect.any(Number),
        removedRecords: expect.any(Number),
        approvalEvidenceRefs: 1,
        releaseEvidenceRefs: 1,
        rollbackEvidenceRefs: 1
      })
    });
    expect(rollbackProof.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "memory_consolidation_rollback_apply_status", status: "passed" }),
      expect.objectContaining({ id: "memory_rollback_approval_evidence_available", status: "passed" })
    ]));
    expect(JSON.stringify(rollbackProof)).not.toContain("Old scratch notes");
    expect(JSON.stringify(rollbackProof)).not.toContain("team proof communication evidence");

    const rollbackDir = await mkdtemp(path.join(tmpdir(), "omega-memory-consolidation-rollback-"));
    const rollbackStorePath = path.join(rollbackDir, "rollback-applications.json");
    const rollbackStore = new FileMemoryConsolidationRollbackApplyStore(rollbackStorePath);
    await rollbackStore.save(rollbackDryRun);
    await rollbackStore.save(rollbackApplied);
    expect(await rollbackStore.latest({ receiptId: receipt.id })).toMatchObject({ id: rollbackApplied.id });
    expect(await rollbackStore.list({ status: "applied" })).toHaveLength(1);
    const reloadedRollbackStore = new FileMemoryConsolidationRollbackApplyStore(rollbackStorePath);
    expect(await reloadedRollbackStore.get(rollbackApplied.id)).toMatchObject({ id: rollbackApplied.id });
    const inMemoryRollbackStore = new InMemoryMemoryConsolidationRollbackApplyStore();
    await inMemoryRollbackStore.save(rollbackDryRun);
    await inMemoryRollbackStore.save(rollbackApplied);
    expect(await inMemoryRollbackStore.list({ mode: "dry_run" })).toEqual([expect.objectContaining({ id: rollbackDryRun.id })]);
  });

  it("blocks drifted consolidation apply by default and preserves unrelated memory when drift is allowed", async () => {
    const memory = new InMemoryMemoryStore();
    const stale = await memory.put({
      scope: "workspace",
      kind: "working",
      workspaceId: "workspace_drift_consolidation",
      agentId: "agent_consolidation",
      content: "Old working memory should archive only if the source is still current.",
      tags: ["scratch"],
      importance: 0.6
    });
    const bundle = await memory.exportSnapshot({
      label: "consolidation-drift-source",
      includeOperations: true
    });
    const plan = createMemoryConsolidationPlanFromBundle(bundle, {
      now: "2030-01-01T00:00:00.000Z",
      reviewerId: "operator_memory"
    });
    const receipt = createMemoryConsolidationReceipt(plan, {
      now: "2030-01-01T01:00:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      reviewStatus: "approved",
      reviewEvidenceRefs: ["review:approved-memory-apply"],
      evalEvidenceRefs: ["eval:retrieval-quality"],
      requireEvalEvidence: true
    });
    const rehearsal = rehearseMemoryConsolidationApply(receipt, {
      now: "2030-01-01T01:30:00.000Z",
      actorId: "agent_consolidation",
      reviewerId: "operator_memory",
      rehearsalEvidenceRefs: ["rehearsal:memory-apply-drift"],
      rehearsedActionIds: receipt.actions.map((action) => action.id)
    });
    const unrelated = await memory.put({
      scope: "workspace",
      kind: "working",
      workspaceId: "workspace_drift_consolidation",
      agentId: "agent_consolidation",
      content: "New live memory arrived after the consolidation source was exported.",
      tags: ["live"],
      importance: 0.7
    });
    const operationsBeforeBlockedApply = await memory.listOperations();

    const blocked = await applyMemoryConsolidationReceipt({
      memory,
      sourceBundle: bundle,
      receipt,
      rehearsal,
      mode: "apply",
      now: "2030-01-01T02:00:00.000Z"
    });

    expect(blocked).toMatchObject({
      status: "blocked",
      applied: false,
      checks: expect.arrayContaining([
        expect.objectContaining({ name: "source_snapshot_current", status: "failed" })
      ])
    });
    expect((await memory.list("workspace")).map((record) => record.id)).toContain(unrelated.id);
    expect(await memory.listOperations()).toHaveLength(operationsBeforeBlockedApply.length);
    expect(await memory.listOperations({ kind: "snapshot.restore" })).toHaveLength(0);

    const allowed = await applyMemoryConsolidationReceipt({
      memory,
      sourceBundle: bundle,
      receipt,
      rehearsal,
      mode: "apply",
      now: "2030-01-01T02:30:00.000Z",
      allowSourceSnapshotDrift: true
    });
    const liveRecords = await memory.list("workspace");

    expect(allowed).toMatchObject({
      status: "applied",
      applied: true,
      checks: expect.arrayContaining([
        expect.objectContaining({ name: "source_snapshot_current", status: "passed" })
      ])
    });
    expect(liveRecords.find((record) => record.id === stale.id)).toMatchObject({
      id: stale.id,
      kind: "episodic"
    });
    expect(liveRecords.map((record) => record.id)).toContain(unrelated.id);
    expect(await memory.listOperations({ kind: "snapshot.restore" })).toHaveLength(1);
  });

  it("summarizes rest-cycle pressure from a snapshot before mutating sleep-like memory", async () => {
    const memory = new InMemoryMemoryStore();
    const staleWorking = await memory.put({
      scope: "workspace",
      kind: "working",
      workspaceId: "workspace_rest_pressure",
      agentId: "agent_rest_pressure",
      content: "Old scratch notes should leave active attention before the next work block.",
      tags: ["scratch"],
      importance: 0.61
    });
    const importantEpisode = await memory.put({
      scope: "workspace",
      kind: "episodic",
      workspaceId: "workspace_rest_pressure",
      agentId: "agent_rest_pressure",
      content: "The release incident showed that skipped evidence makes later recall unreliable.",
      tags: ["incident"],
      importance: 0.93
    });
    const procedureCandidate = await memory.put({
      scope: "workspace",
      kind: "episodic",
      workspaceId: "workspace_rest_pressure",
      agentId: "agent_rest_pressure",
      content: "Before promotion, run retrieval proof and record operator review evidence.",
      tags: ["procedure", "release"],
      importance: 0.88
    });
    const expired = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_rest_pressure",
      agentId: "agent_rest_pressure",
      content: "Temporary staging endpoint for last quarter is retired.",
      tags: ["temporary"],
      importance: 0.4,
      metadata: { expiresAt: "2020-01-01T00:00:00.000Z" }
    });
    const duplicateStrong = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_rest_pressure",
      agentId: "agent_rest_pressure",
      content: "Stable release memory requires retrieval evidence.",
      tags: ["stable-fact"],
      importance: 0.8
    });
    const duplicateWeak = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_rest_pressure",
      agentId: "agent_rest_pressure",
      content: "Stable release memory requires retrieval evidence.",
      tags: ["stable-fact"],
      importance: 0.2
    });
    const contradiction = await memory.createLink({
      sourceId: importantEpisode.id,
      targetId: duplicateStrong.id,
      kind: "contradicts",
      label: "incident contradicts release memory"
    });
    const bundle = await memory.exportSnapshot({
      workspaceId: "workspace_rest_pressure",
      label: "rest-pressure-source",
      includeOperations: true
    });
    const receiptStore = new InMemoryMemoryConsolidationReceiptStore();
    const operationsBeforePressure = await memory.listOperations();
    const recordsBeforePressure = await memory.list("workspace");
    const pressure = createMemoryRestCyclePressureFromBundle(bundle, {
      scheduleId: "nightly-memory",
      now: "2030-01-01T00:00:00.000Z",
      intervalMs: 24 * 60 * 60 * 1000,
      lastRunAt: "2029-12-30T00:00:00.000Z",
      reviewerId: "operator_memory",
      reason: "pre-cycle rest pressure review"
    });
    const json = memoryRestCyclePressureToJson(pressure);
    const summary = summarizeMemoryRestCyclePressure(pressure);

    expect(pressure).toMatchObject({
      protocol: "omega-memory-rest-cycle-pressure/v0",
      id: expect.stringMatching(/^memrest_/),
      status: "review_required",
      dueState: { due: true, reason: "interval_elapsed" },
      sourceBundleId: bundle.id,
      sourceSnapshotId: bundle.snapshot.id,
      scheduleId: "nightly-memory"
    });
    expect(pressure.plan.rollback).toMatchObject({ bundleId: bundle.id, snapshotId: bundle.snapshot.id });
    expect(pressure.plan.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "promote_procedural_memory",
        recordIds: [procedureCandidate.id],
        proposedMutation: expect.objectContaining({
          kind: "promote_record_kind",
          recordId: procedureCandidate.id,
          toKind: "procedural"
        })
      })
    ]));
    expect(pressure.pressure).toMatchObject({
      staleWorkingMemory: 1,
      importantEpisodesForReplay: expect.any(Number),
      proceduralPromotionCandidates: 1,
      pruneCandidates: 2,
      expiredPruneCandidates: 1,
      duplicatePruneCandidates: 1,
      conflictReviewActions: 1,
      retrievalRefreshActions: 1
    });
    expect(pressure.actionCounts).toMatchObject({
      archive_working_memory: 1,
      prune_memory: 2,
      review_conflict: 1,
      refresh_retrieval_index: 1
    });
    expect(pressure.gateCounts).toMatchObject({ pending: 2, failed: 0 });
    expect(pressure.topActions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "archive_working_memory", recordIds: [staleWorking.id] }),
      expect.objectContaining({ kind: "review_conflict", linkIds: [contradiction.id] })
    ]));
    expect(pressure.plan.actions.filter((action) => action.kind === "prune_memory").flatMap((action) => action.recordIds)).toEqual(
      expect.arrayContaining([expired.id, duplicateWeak.id])
    );
    expect(pressure.recommendedNextActions).toEqual(expect.arrayContaining([
      "Create a consolidation receipt for the plan.",
      "Attach operator review evidence before apply.",
      "Resolve memory conflict review actions before promotion.",
      "Run retrieval evaluation after index refresh."
    ]));
    expect(json).toMatchObject({
      protocol: "omega-memory-rest-cycle-pressure/v0",
      status: "review_required",
      dueState: expect.objectContaining({ reason: "interval_elapsed" }),
      plan: expect.objectContaining({
        id: pressure.plan.id,
        rollback: {
          bundleId: bundle.id,
          snapshotId: bundle.snapshot.id,
          action: "restore_from_bundle"
        }
      }),
      topActions: expect.arrayContaining([
        expect.objectContaining({ kind: "archive_working_memory", recordIds: [staleWorking.id] }),
        expect.objectContaining({ kind: "promote_procedural_memory", recordIds: [procedureCandidate.id] })
      ]),
      summary: expect.objectContaining({
        actions: pressure.plan.actions.length,
        dueReason: "interval_elapsed",
        sideEffects: {
          mode: "read_only_pressure",
          memoryWrites: 0,
          receiptWrites: 0,
          promotionWrites: 0,
          rollbackWrites: 0,
          proposedMutations: pressure.plan.actions.filter((action) => action.proposedMutation !== undefined).length
        },
        rollback: {
          bundleId: bundle.id,
          snapshotId: bundle.snapshot.id,
          action: "restore_from_bundle"
        },
        pressure: expect.objectContaining({ staleWorkingMemory: 1 }),
        topActions: expect.arrayContaining([
          expect.objectContaining({ kind: "archive_working_memory", recordIds: [staleWorking.id] })
        ])
      })
    });
    expect(summary).toMatchObject({
      sourceBundleId: bundle.id,
      sourceSnapshotId: bundle.snapshot.id,
      status: "review_required",
      due: true,
      dueReason: "interval_elapsed",
      pendingGates: 2,
      actionCounts: expect.objectContaining({ refresh_retrieval_index: 1 }),
      sideEffects: {
        mode: "read_only_pressure",
        memoryWrites: 0,
        receiptWrites: 0,
        promotionWrites: 0,
        rollbackWrites: 0,
        proposedMutations: pressure.plan.actions.filter((action) => action.proposedMutation !== undefined).length
      },
      rollback: {
        bundleId: bundle.id,
        snapshotId: bundle.snapshot.id,
        action: "restore_from_bundle"
      },
      pressure: expect.objectContaining({ staleWorkingMemory: 1 }),
      topActions: expect.arrayContaining([
        expect.objectContaining({ kind: "archive_working_memory", recordIds: [staleWorking.id] }),
        expect.objectContaining({ kind: "review_conflict", linkIds: [contradiction.id] })
      ])
    });
    const recordsAfterPressure = await memory.list("workspace");
    expect(recordsAfterPressure).toEqual(recordsBeforePressure);
    expect(recordsAfterPressure.find((record) => record.id === procedureCandidate.id)).toMatchObject({ kind: "episodic" });
    expect(recordsAfterPressure.some((record) => record.kind === "procedural")).toBe(false);
    expect(await memory.listOperations()).toEqual(operationsBeforePressure);
    expect(await receiptStore.list({ sourceBundleId: bundle.id })).toHaveLength(0);
    expect(recordsAfterPressure.map((record) => record.id)).toEqual(expect.arrayContaining([
      staleWorking.id,
      expired.id,
      duplicateWeak.id
    ]));

    const idleBundle = await new InMemoryMemoryStore().exportSnapshot({ label: "idle-rest-pressure" });
    const idlePressure = createMemoryRestCyclePressureFromBundle(idleBundle, {
      now: "2030-01-01T00:00:00.000Z",
      intervalMs: 24 * 60 * 60 * 1000,
      lastRunAt: "2029-12-31T12:00:00.000Z"
    });
    expect(idlePressure).toMatchObject({
      status: "idle",
      dueState: { due: false, reason: "not_due" },
      pressure: expect.objectContaining({ actions: 0 })
    });
  });

  it("rejects invalid memory consolidation options at the API boundary", async () => {
    const memory = new InMemoryMemoryStore();
    const bundle = await memory.exportSnapshot({ label: "empty-consolidation-source" });

    expect(() => createMemoryConsolidationPlanFromBundle(bundle, { now: "not-a-date" })).toThrow(RangeError);
    expect(() => createMemoryConsolidationPlanFromBundle(bundle, { maxWorkingMemoryAgeMs: -1 })).toThrow(RangeError);
    expect(() => createMemoryConsolidationPlanFromBundle(bundle, { replayImportanceThreshold: Number.NaN })).toThrow(RangeError);
    expect(() => createMemoryConsolidationPlanFromBundle(bundle, { lowImportanceThreshold: 2 })).toThrow(RangeError);
  });

  it("runs scheduled offline consolidation cycles through held receipts without mutating memory", async () => {
    const memory = new InMemoryMemoryStore();
    const receiptDir = await mkdtemp(path.join(tmpdir(), "omega-memory-cycle-receipts-"));
    const receiptPath = path.join(receiptDir, "receipts.json");
    const receiptStore = new FileMemoryConsolidationReceiptStore(receiptPath);
    const staleWorking = await memory.put({
      scope: "workspace",
      kind: "working",
      workspaceId: "workspace_cycle",
      agentId: "agent_cycle",
      content: "Scratch coordination notes should be archived during the maintenance rhythm.",
      tags: ["scratch", "cycle"],
      importance: 0.7
    });

    expect(createMemoryConsolidationCycleDueState({
      now: "2030-01-01T00:30:00.000Z",
      intervalMs: 60 * 60 * 1000,
      lastRunAt: "2030-01-01T00:00:00.000Z"
    })).toMatchObject({
      due: false,
      reason: "not_due",
      remainingMs: 30 * 60 * 1000
    });

    const first = await runMemoryConsolidationCycle({
      memory,
      receiptStore,
      scheduleId: "nightly-memory",
      intervalMs: 60 * 60 * 1000,
      now: "2030-01-01T00:00:00.000Z",
      reviewerId: "operator_memory",
      snapshot: { workspaceId: "workspace_cycle", includeOperations: true },
      metadata: { source: "test-cycle" }
    });
    const firstJson = memoryConsolidationCycleResultToJson(first);

    expect(first).toMatchObject({
      scheduleId: "nightly-memory",
      status: "held",
      dueState: { due: true, reason: "never_run" },
      receipt: expect.objectContaining({
        status: "held",
        applyDecision: "hold",
        metadata: expect.objectContaining({ scheduleId: "nightly-memory" })
      })
    });
    expect(first.plan?.actions.map((action) => action.kind)).toContain("archive_working_memory");
    expect(firstJson.summary).toMatchObject({
      scheduleId: "nightly-memory",
      status: "held",
      receiptStatus: "held",
      pendingChecks: expect.any(Number)
    });
    await expect(receiptStore.latest({ scheduleId: "nightly-memory" })).resolves.toMatchObject({
      id: first.receipt?.id
    });

    const skipped = await runMemoryConsolidationCycle({
      memory,
      receiptStore,
      scheduleId: "nightly-memory",
      intervalMs: 60 * 60 * 1000,
      now: "2030-01-01T00:30:00.000Z",
      includeBundle: false
    });
    expect(skipped).toMatchObject({
      status: "skipped",
      dueState: { due: false, reason: "not_due" }
    });
    expect(skipped.bundle).toBeUndefined();
    expect((await receiptStore.list({ scheduleId: "nightly-memory" }))).toHaveLength(1);

    const forced = await runMemoryConsolidationCycle({
      memory,
      receiptStore,
      scheduleId: "nightly-memory",
      intervalMs: 60 * 60 * 1000,
      force: true,
      now: "2030-01-01T00:30:00.000Z",
      receipt: {
        reviewStatus: "approved",
        reviewEvidenceRefs: ["review:operator-memory"],
        evalEvidenceRefs: ["eval:retrieval-quality"],
        requireEvalEvidence: true
      }
    });
    expect(forced).toMatchObject({
      status: "ready",
      dueState: { due: true, reason: "forced" },
      receipt: expect.objectContaining({
        status: "ready",
        applyDecision: "apply"
      })
    });
    expect(await new FileMemoryConsolidationReceiptStore(receiptPath).list({ scheduleId: "nightly-memory" })).toHaveLength(2);
    expect((await memory.list("workspace")).map((record) => record.id)).toContain(staleWorking.id);
  });

  it("blocks migration review when task-private memory enters a snapshot", async () => {
    const memory = new InMemoryMemoryStore();
    const baseline = await memory.exportSnapshot({ label: "sensitive-baseline" });
    await memory.put({
      scope: "workspace",
      kind: "procedural",
      workspaceId: "workspace_sensitive",
      content: "Private benchmark solution should never migrate into durable shared memory.",
      tags: ["benchmark-private"],
      importance: 0.96,
      metadata: {
        containsTaskPrivateData: true
      }
    });
    const candidate = await memory.exportSnapshot({ workspaceId: "workspace_sensitive", label: "sensitive-candidate" });
    const review = createMemorySnapshotMigrationReview(diffMemorySnapshotBundles(baseline, candidate));
    const applyDecision = evaluateMemorySnapshotMigrationApply(review);

    expect(review.status).toBe("blocked");
    expect(review.risk).toBe("critical");
    expect(review.gates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "no_sensitive_memory", status: "failed" }),
        expect.objectContaining({ name: "high_importance_reviewed", status: "pending" })
      ])
    );
    expect(review.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "blocker",
          entityKind: "record",
          message: expect.stringContaining("sensitive memory")
        })
      ])
    );
    expect(applyDecision).toMatchObject({
      ok: false,
      status: "blocked",
      failedGates: expect.arrayContaining([expect.objectContaining({ name: "no_sensitive_memory" })]),
      blockingFindings: expect.arrayContaining([expect.objectContaining({ severity: "blocker" })])
    });
  });

  it("assembles budgeted context packs with memory kind filters and summaries", async () => {
    const memory = new FileMemoryStore(path.join(await mkdtemp(path.join(tmpdir(), "omega-context-pack-")), "memory.json"));
    await memory.put({
      scope: "workspace",
      kind: "procedural",
      workspaceId: "workspace_context",
      agentId: "agent_context",
      content: "Always run focused tests before broad verification.",
      tags: ["testing"],
      importance: 0.9
    });
    await memory.put({
      scope: "workspace",
      kind: "preference",
      workspaceId: "workspace_context",
      agentId: "agent_context",
      content: "Prefer verbose release notes.",
      tags: ["style"],
      importance: 0.7
    });
    const agent: AgentSpec = {
      id: "agent_context",
      name: "Context Agent",
      instructions: "Use context packs.",
      model: "echo",
      memory: {
        enabled: true,
        scopes: ["workspace"],
        kinds: ["procedural"],
        topK: 4,
        contextBudget: 128
      }
    };

    const pack = await assembleContextPack({
      memory,
      agent,
      input: { input: "How should I verify focused tests?", workspaceId: "workspace_context" },
      context: {
        runId: "run_context",
        traceId: "trace_context",
        agent,
        sessionId: "session_context",
        workspaceId: "workspace_context"
      }
    });
    const summary = summarizeContextPack(pack);
    const updated = await memory.put({
      scope: "workspace",
      kind: "procedural",
      workspaceId: "workspace_context",
      agentId: "agent_context",
      content: "Run focused tests, then typecheck before broad verification.",
      tags: ["testing"],
      importance: 0.95
    });
    const nextPack = buildContextPack(
      [
        {
          record: updated,
          score: 0.95
        }
      ],
      { query: pack.query, tokenBudget: 128 }
    );
    const diff = diffContextPackVersions(pack.version, nextPack.version);

    expect(pack.entries).toHaveLength(1);
    expect(pack.entries[0]?.record.kind).toBe("procedural");
    expect(pack.entries[0]?.record.scope).toBe("workspace");
    // RTL2: automatic recall without an own retrieval policy is hybrid, so the entry carries the hybrid match reason.
    // keywordStem: the query word "tests" now also meets the tag "testing", so one tag match is reported.
    expect(pack.entries[0]?.reason).toBe("Hybrid retrieval matched 2 keyword tokens, 1 tag match with importance and recency reranking.");
    expect(summary.entries).toEqual([
      expect.objectContaining({
        citation: expect.stringMatching(/^mem:/),
        scope: "workspace",
        kind: "procedural"
      })
    ]);
    expect(summary.tokenBudget).toBe(128);
    expect(diff.added).toHaveLength(1);
    expect(diff.removed).toHaveLength(1);
  });
});

describe("persistent continual learning", () => {
  it("persists learning items and blocks non-promotable benchmark signals", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-learning-"));
    const learning = new FileLearningStore(path.join(dir, "learning.json"));
    const memory = new FileMemoryStore(path.join(dir, "memory.json"));
    const engine = new ContinualLearningEngine({
      store: learning,
      writeMemory: (record) => memory.put(record)
    });
    const agent: AgentSpec = {
      id: "agent_learning",
      name: "Learning Agent",
      instructions: "Learn carefully.",
      model: "echo",
      learning: {
        mode: "automatic",
        minConfidence: 0.5,
        scopes: ["agent"]
      }
    };

    const blocked = await engine.captureSignal(agent, {
      kind: "procedure",
      content: "Task-private benchmark command succeeded.",
      confidence: 0.9,
      source: "terminal.exec",
      tags: ["private-benchmark"],
      metadata: {
        benchmark: "private-benchmark",
        noPromote: true,
        promotionAllowed: false
      }
    });

    const promoted = await engine.captureSignal(agent, {
      kind: "fact",
      content: "General lessons can be promoted when policy allows it.",
      confidence: 0.9,
      source: "unit-test",
      tags: ["general"]
    });

    const reloaded = new FileLearningStore(path.join(dir, "learning.json"));
    const items = await reloaded.list("agent_learning");
    const memories = await memory.list("agent");

    expect(blocked?.status).toBe("candidate");
    expect(blocked?.metadata?.promotionBlocked).toBe(true);
    expect(promoted?.status).toBe("promoted");
    expect(items).toHaveLength(2);
    expect(memories.map((record) => record.content)).toContain("General lessons can be promoted when policy allows it.");
    expect(memories.map((record) => record.content)).not.toContain("Task-private benchmark command succeeded.");
    await expect(engine.promote(agent, blocked!)).rejects.toThrow("non-promotable");
  });

  it("derives governed learning signals from human, management, nature-inspired, and dharmic experience patterns", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-experience-learning-"));
    const learning = new FileLearningStore(path.join(dir, "learning.json"));
    const memory = new FileMemoryStore(path.join(dir, "memory.json"));
    const engine = new ContinualLearningEngine({
      store: learning,
      writeMemory: (record) => memory.put(record)
    });
    const agent: AgentSpec = {
      id: "agent_experience_learning",
      name: "Experience Learning Agent",
      instructions: "Learn from experience with review gates.",
      model: "echo",
      learning: {
        mode: "automatic",
        minConfidence: 0.5,
        scopes: ["agent"],
        reviewRequiredFor: ["procedure", "safety", "policy", "human_feedback", "mythic_pattern"]
      }
    };

    const architecture = lifelongLearningArchitectureToJson();
    const signals = createLearningSignalsFromExperience({
      kind: "mythic_pattern",
      summary: "A role-aware duty pattern applies to tool approval boundaries.",
      lesson: "Before optimizing speed, confirm the agent is acting inside its assigned mandate.",
      principles: ["dharma_alignment", "karma_yoga_feedback"],
      evidenceRefs: ["trace_role_boundary"],
      tags: ["policy"]
    });
    const captured = await engine.captureExperience(agent, {
      kind: "management_retrospective",
      summary: "A release failed because the same risky workflow bypass recurred.",
      correction: "Add a release checklist item and regression gate for repeated approval bypasses.",
      outcome: "failed",
      evidenceRefs: ["eval_release_1"],
      tags: ["procedure", "safety"]
    });

    expect(omegaLifelongLearningArchitecture.principles.map((principle) => principle.id)).toEqual(expect.arrayContaining([
      "prediction_error",
      "double_loop",
      "homeostasis",
      "dharma_alignment",
      "satsang_review"
    ]));
    expect(architecture.id).toBe("omega-lifelong-learning");
    expect(signals[0]).toMatchObject({
      kind: "fact",
      source: "mythic_pattern",
      metadata: expect.objectContaining({
        learningArchitectureId: "omega-lifelong-learning",
        reviewRequired: true,
        promotionAllowed: false,
        principles: ["dharma_alignment", "karma_yoga_feedback"]
      })
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      status: "candidate",
      metadata: expect.objectContaining({
        experienceKind: "management_retrospective",
        reviewRequired: true,
        promotionBlocked: true,
        evidenceRefs: ["eval_release_1"]
      })
    });
    expect(await memory.list("agent")).toHaveLength(0);

    const capturedItem = captured[0]!;
    const plan = createLearningArtifactPlan(agent, capturedItem, {
      workflowId: "release-review-workflow",
      releaseId: "release_1",
      ownerId: "ops-lead",
      input: "Run a release approval bypass regression.",
      includeOptionalArtifacts: true
    });
    const planJson = learningArtifactPlanToJson(plan);

    expect(plan.risk).toBe("high");
    expect(plan.gates).toEqual(expect.arrayContaining([
      "human_or_peer_review",
      "eval_or_regression_evidence",
      "promotion_blocked_until_review"
    ]));
    expect(plan.items.map((item) => item.kind)).toEqual(expect.arrayContaining([
      "memory_promotion",
      "agent_eval_case",
      "workflow_eval_case",
      "regression_pack_seed",
      "runbook_entry",
      "release_checklist_item",
      "skill_candidate",
      "optimization_hint"
    ]));
    expect(plan.items.find((item) => item.kind === "release_checklist_item")).toMatchObject({
      requiredBeforePromotion: true,
      payload: expect.objectContaining({
        gate: "learning_policy_review",
        releaseId: "release_1"
      })
    });
    expect(plan.items.find((item) => item.kind === "workflow_eval_case")?.payload).toMatchObject({
      workflowId: "release-review-workflow"
    });
    expect(planJson.learningItemId).toBe(capturedItem.id);

    const evalRegistry = new InMemoryEvalRegistry();
    const regressionStore = new InMemoryRegressionPackStore();
    const materialization = await materializeLearningArtifactPlan(plan, {
      evalRegistry,
      regressionPackStore: regressionStore,
      ownerId: "ops-lead",
      releaseId: "release_1",
      saveWithoutReview: true
    });

    expect(materialization.summary).toMatchObject({
      saved: 4,
      drafted: 5,
      regressionPacks: 2
    });
    expect(await evalRegistry.listSuites({ tag: "learning-artifact" })).toHaveLength(1);
    expect(await evalRegistry.listWorkflowSuites({ tag: "workflow" })).toHaveLength(1);
    expect(await regressionStore.list({ releaseId: "release_1" })).toHaveLength(2);

    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const queuedReviews = await queueLearningArtifactReviews(materialization, reviewStore, {
      ownerId: "ops-lead"
    });
    expect(queuedReviews).toHaveLength(5);
    expect(queuedReviews.map((review) => review.artifactKind)).toEqual(expect.arrayContaining([
      "memory_promotion",
      "runbook_entry",
      "release_checklist_item",
      "skill_candidate",
      "optimization_hint"
    ]));
    const approved = await reviewStore.review(queuedReviews.find((review) => review.artifactKind === "release_checklist_item")!.id, {
      status: "approved",
      reviewerId: "release-owner",
      reviewNotes: "Required for future release gates."
    });
    expect(approved).toMatchObject({
      status: "approved",
      reviewerId: "release-owner"
    });
    expect(await reviewStore.list({ status: "pending" })).toHaveLength(4);
    expect(await reviewStore.list({ status: "approved" })).toHaveLength(1);

    const runbookStore = new InMemoryLearningRunbookStore();
    const releaseChecklistStore = new InMemoryLearningReleaseChecklistStore();
    const appliedChecklist = await applyLearningArtifactReviewById(reviewStore, approved.id, {
      runbookStore,
      releaseChecklistStore,
      appliedBy: "release-owner"
    });
    expect(appliedChecklist).toMatchObject({
      status: "applied",
      artifactKind: "release_checklist_item"
    });
    expect(await releaseChecklistStore.list({ releaseId: "release_1" })).toHaveLength(1);
    expect((await reviewStore.get(approved.id))?.status).toBe("applied");

    const runbookReview = await reviewStore.review(queuedReviews.find((review) => review.artifactKind === "runbook_entry")!.id, {
      status: "approved",
      reviewerId: "ops-lead"
    });
    const appliedRunbook = await applyLearningArtifactReviewById(reviewStore, runbookReview.id, {
      runbookStore,
      releaseChecklistStore,
      appliedBy: "ops-lead"
    });
    expect(appliedRunbook).toMatchObject({
      status: "applied",
      artifactKind: "runbook_entry"
    });
    expect(await runbookStore.list({ agentId: agent.id })).toHaveLength(1);

    const skillStore = new InMemoryLearningSkillStore();
    const skillRegistry = new SkillRegistry();
    const skillReview = await reviewStore.review(queuedReviews.find((review) => review.artifactKind === "skill_candidate")!.id, {
      status: "approved",
      reviewerId: "skill-owner"
    });
    const appliedSkill = await applyLearningArtifactReviewById(reviewStore, skillReview.id, {
      runbookStore,
      releaseChecklistStore,
      learningSkillStore: skillStore,
      skillRegistry,
      appliedBy: "skill-owner"
    });
    expect(appliedSkill).toMatchObject({
      status: "applied",
      artifactKind: "skill_candidate",
      learningSkill: expect.objectContaining({
        agentId: agent.id,
        skillName: expect.stringMatching(/^learned\./)
      })
    });
    expect(await skillStore.list({ agentId: agent.id })).toHaveLength(1);
    expect(skillRegistry.get(appliedSkill.learningSkill!.skillName)?.instructions).toContain("Add a release checklist item");
    const promotionReview = appliedSkill.learningSkill!.metadata?.promotionReview as {
      readonly ready?: boolean;
      readonly passed?: number;
      readonly pending?: number;
      readonly requiredGates?: readonly string[];
    };
    expect(promotionReview).toMatchObject({
      ready: false,
      passed: 1,
      pending: 2,
      requiredGates: ["permission_review", "eval_pass", "rollback_ref"]
    });
    expect(appliedSkill.learningSkillPromotion).toMatchObject({
      ready: false,
      passed: 1,
      pending: 2
    });
  });

  it("filters learning artifact reviews by release and shared-memory lease remediation scope", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    await reviewStore.enqueue({
      sourceMaterializationId: "mat_scope_a",
      planId: "learn_plan_scope",
      agentId: "agent_scope",
      learningItemId: "learn_scope",
      itemId: "lease_plan_a:runbook",
      planItemKind: "runbook_entry",
      artifactKind: "runbook_entry",
      risk: "medium",
      gates: ["human_or_peer_review"],
      requiredBeforePromotion: false,
      payload: {
        heading: "Shared-memory lease repair",
        body: "Use lease evidence before memory writes."
      },
      evidenceRefs: ["release:release_a", "shared-memory-lease-remediation:lease_plan_a"],
      tags: ["shared-memory-lease"],
      metadata: {
        releaseId: "release_a",
        sharedMemoryLeaseRemediationPlanId: "lease_plan_a"
      }
    });
    await reviewStore.enqueue({
      sourceMaterializationId: "mat_scope_b",
      planId: "learn_plan_scope",
      agentId: "agent_scope",
      learningItemId: "learn_scope",
      itemId: "lease_plan_a:checklist",
      planItemKind: "release_checklist_item",
      artifactKind: "release_checklist_item",
      risk: "high",
      gates: ["human_or_peer_review"],
      requiredBeforePromotion: true,
      payload: {
        releaseId: "release_a",
        gate: "shared_memory_lease_repair",
        sharedMemoryLeaseRemediationPlanId: "lease_plan_a",
        sharedMemoryLeaseRemediationActionId: "lease_action_permissions"
      },
      evidenceRefs: ["release:release_a", "shared-memory-lease-remediation:lease_plan_a"],
      tags: ["shared-memory-lease", "checklist"]
    });
    await reviewStore.enqueue({
      sourceMaterializationId: "mat_scope_c",
      planId: "learn_plan_scope",
      agentId: "agent_scope",
      learningItemId: "learn_scope",
      itemId: "lease_plan_b:checklist",
      planItemKind: "release_checklist_item",
      artifactKind: "release_checklist_item",
      risk: "medium",
      gates: ["human_or_peer_review"],
      requiredBeforePromotion: false,
      payload: {
        releaseId: "release_b",
        gate: "shared_memory_lease_repair",
        sharedMemoryLeaseRemediationPlanId: "lease_plan_b",
        sharedMemoryLeaseRemediationActionId: "lease_action_context"
      },
      evidenceRefs: ["release:release_b", "shared-memory-lease-remediation:lease_plan_b"],
      tags: ["shared-memory-lease", "checklist"]
    });

    expect(await reviewStore.list({ releaseId: "release_a" })).toHaveLength(2);
    expect(await reviewStore.list({
      releaseId: "release_a",
      sharedMemoryLeaseRemediationPlanId: "lease_plan_a"
    })).toHaveLength(2);
    expect(await reviewStore.list({
      releaseId: "release_a",
      sharedMemoryLeaseRemediationActionIds: ["lease_action_permissions"]
    })).toHaveLength(1);
    expect(await reviewStore.list({
      releaseId: "release_b",
      sharedMemoryLeaseRemediationPlanId: "lease_plan_a"
    })).toHaveLength(0);
  });

  it("routes protocol evolution through learning review before applying communication policy", async () => {
    const agent: AgentSpec = {
      id: "agent_protocol_learning",
      name: "Protocol Learning Agent",
      instructions: "Learn team communication policy from failed workflow evals.",
      model: "echo",
      learning: { mode: "supervised", scopes: ["agent"], reviewRequiredFor: ["procedure"] }
    };
    const evolution = planWorkflowCommunicationProtocolEvolution({
      evalResults: [{
        id: "protocol_learning_eval",
        workflowId: "release-flow",
        passed: false,
        score: 0.3,
        passedCases: 0,
        failedCases: 1,
        caseResults: [{
          id: "missing_handoff_contract",
          input: { task: "coordinate release" },
          passed: false,
          score: 0.3,
          workflowRunId: "workflow_run_protocol_learning",
          traceId: "trace_protocol_learning",
          traceIds: ["trace_protocol_learning"],
          output: {
            id: "workflow_run_protocol_learning",
            workflowId: "release-flow",
            traceId: "trace_protocol_learning",
            status: "succeeded",
            startedAt: "2026-01-01T00:00:00.000Z",
            endedAt: "2026-01-01T00:00:01.000Z",
            supersteps: 1,
            output: { status: "drafted" },
            steps: [],
            checkpoints: []
          },
          judgeSpecs: [{
            id: "handoff_integrity",
            kind: "workflow.agent.handoff_integrity",
            required: true,
            params: { min: 1, requiredMetadata: ["handoffContract"] }
          }],
          judgeResults: [{
            id: "handoff_integrity",
            kind: "workflow.agent.handoff_integrity",
            passed: false,
            score: 0.2,
            weight: 1,
            required: true,
            reason: "handoff contract missing",
            metadata: { min: 1, requiredMetadata: ["handoffContract"] }
          }],
          traceEvents: []
        }]
      }],
      protocolId: "release-coordination",
      workflowId: "release-flow",
      releaseId: "release_protocol_learning",
      ownerId: "ops",
      reviewerId: "lead"
    });

    const plan = createLearningArtifactPlanFromWorkflowCommunicationProtocolEvolution(agent, evolution, {
      workflowId: "release-flow",
      releaseId: "release_protocol_learning",
      ownerId: "ops"
    });

    expect(plan).toMatchObject({
      risk: "high",
      learningItemId: evolution.id,
      metadata: expect.objectContaining({
        source: "workflow_communication_protocol_evolution",
        protocolId: "release-coordination"
      })
    });
    expect(plan.items.map((item) => item.kind)).toEqual(expect.arrayContaining([
      "workflow_communication_policy",
      "runbook_entry",
      "release_checklist_item"
    ]));
    expect(plan.items.find((item) => item.kind === "workflow_communication_policy")?.payload).toMatchObject({
      protocolId: "release-coordination",
      createInput: expect.objectContaining({
        policyId: "release-coordination",
        workflowId: "release-flow",
        status: "accepted",
        releaseId: "release_protocol_learning"
      })
    });

    const materialization = await materializeLearningArtifactPlan(plan);
    expect(materialization.summary).toMatchObject({ drafted: 3 });

    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const reviews = await queueLearningArtifactReviews(materialization, reviewStore, { ownerId: "ops" });
    const policyReview = reviews.find((review) => review.artifactKind === "workflow_communication_policy")!;
    expect(policyReview).toMatchObject({
      planItemKind: "workflow_communication_policy",
      requiredBeforePromotion: true,
      risk: "high",
      ownerId: "ops"
    });

    const approved = await reviewStore.review(policyReview.id, {
      status: "approved",
      reviewerId: "lead",
      reviewNotes: "Protocol policy can be applied after review."
    });
    const communicationPolicies = new InMemoryWorkflowCommunicationPolicyStore();
    const applied = await applyLearningArtifactReviewById(reviewStore, approved.id, {
      workflowCommunicationPolicyStore: communicationPolicies,
      appliedBy: "lead"
    });

    expect(applied).toMatchObject({
      status: "applied",
      artifactKind: "workflow_communication_policy",
      workflowCommunicationPolicy: expect.objectContaining({
        policyId: "release-coordination",
        workflowId: "release-flow",
        status: "accepted",
        adaptationId: "release-coordination.evolution"
      })
    });
    await expect(communicationPolicies.latest("release-coordination")).resolves.toMatchObject({
      id: applied.workflowCommunicationPolicy!.id
    });
    expect((await reviewStore.get(approved.id))?.status).toBe("applied");
  });

  it("routes route-dispatch-shaped workflow optimization policy promotion through learning review", async () => {
    const agent: AgentSpec = {
      id: "agent_route_dispatch_learning",
      name: "Route Dispatch Learning Agent",
      instructions: "Learn route-dispatch communication policy from accepted workflow optimizations.",
      model: "echo",
      learning: { mode: "supervised", scopes: ["agent"], reviewRequiredFor: ["procedure"] }
    };
    const workflowOptimizationResult: WorkflowOptimizationResult = {
      id: "workflow_opt_route_dispatch",
      accepted: true,
      selected: {
        candidate: {
          id: "current",
          workflow: {
            id: "release-route-workflow",
            name: "Release Route Workflow",
            nodes: [],
            edges: []
          }
        },
        score: 0.92,
        passed: true,
        evalResults: [],
        violations: []
      },
      baseline: {
        candidate: {
          id: "baseline",
          workflow: {
            id: "baseline-route-workflow",
            name: "Baseline Route Workflow",
            nodes: [],
            edges: []
          }
        },
        score: 0.71,
        passed: true,
        evalResults: [],
        violations: []
      },
      candidates: [],
      constraints: {
        minScore: 0,
        minImprovement: 0.01,
        requireAllPassed: true,
        maxFailedSuites: 0
      },
      communicationProfile: {
        id: "route-dispatch-communication",
        requiredHandoffMetadata: ["shipCockpitRouteDispatchId", "routeOwner", "routePolicy"],
        requireHandoffPolicy: true,
        requireHandoffPolicyExpectedEvidence: true,
        maxInteractionLatencyMs: 60000
      },
      metadata: {
        communicationProfileSource: "route-dispatch",
        shipCockpitRouteDispatchPlanId: "ship_cockpit_route_dispatch_plan_rel_1",
        shipCockpitRouteDispatchProtocol: "omega-ship-cockpit-route-dispatch-optimization/v0",
        shipCockpitRouteDispatchOptimization: {
          id: "ship_route_profile_rel_1",
          protocol: "omega-ship-cockpit-route-dispatch-optimization/v0",
          sourcePlanId: "ship_cockpit_route_dispatch_plan_rel_1",
          evidenceIds: ["ship_route_receipt_1"],
          routeActions: ["optimize_ship_cockpit_route_policy"],
          remediationActions: ["repair_unclosed_ship_cockpit_routes"]
        }
      }
    };
    const promotion = planWorkflowCommunicationPolicyPromotion({
      workflowOptimizationResult,
      policyId: "route-dispatch-policy",
      workflowId: "release-route-workflow",
      status: "accepted",
      releaseId: "release_route_dispatch",
      ownerId: "ops",
      reviewerId: "lead"
    });

    const plan = createLearningArtifactPlanFromWorkflowCommunicationPolicyPromotion(agent, promotion, {
      workflowId: "release-route-workflow",
      releaseId: "release_route_dispatch",
      ownerId: "ops"
    });

    expect(plan).toMatchObject({
      risk: "high",
      learningItemId: "workflow_opt_route_dispatch",
      metadata: expect.objectContaining({
        source: "workflow_communication_policy_promotion",
        policyId: "route-dispatch-policy",
        routeDispatchPlanId: "ship_cockpit_route_dispatch_plan_rel_1",
        routeDispatchShaped: true
      })
    });
    expect(plan.gates).toEqual(expect.arrayContaining([
      "ship_cockpit_route_dispatch_plan_reviewed",
      "route_owner_and_closure_latency_reviewed",
      "route_dispatch_evidence_preserved"
    ]));
    expect(plan.items.map((item) => item.kind)).toEqual(expect.arrayContaining([
      "workflow_communication_policy",
      "runbook_entry",
      "release_checklist_item",
      "optimization_hint"
    ]));
    expect(plan.items.find((item) => item.kind === "workflow_communication_policy")?.payload).toMatchObject({
      policyId: "route-dispatch-policy",
      createInput: expect.objectContaining({
        policyId: "route-dispatch-policy",
        workflowOptimizationResult: expect.objectContaining({
          id: "workflow_opt_route_dispatch"
        })
      }),
      routeDispatchPlanId: "ship_cockpit_route_dispatch_plan_rel_1"
    });

    const materialization = await materializeLearningArtifactPlan(plan);
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const reviews = await queueLearningArtifactReviews(materialization, reviewStore, { ownerId: "ops" });
    expect(reviews.map((review) => review.artifactKind)).toEqual(expect.arrayContaining([
      "workflow_communication_policy",
      "runbook_entry",
      "release_checklist_item",
      "optimization_hint"
    ]));

    const policyReview = reviews.find((review) => review.artifactKind === "workflow_communication_policy")!;
    const approved = await reviewStore.review(policyReview.id, {
      status: "approved",
      reviewerId: "lead"
    });
    const communicationPolicies = new InMemoryWorkflowCommunicationPolicyStore();
    const applied = await applyLearningArtifactReviewById(reviewStore, approved.id, {
      workflowCommunicationPolicyStore: communicationPolicies,
      appliedBy: "lead"
    });
    expect(applied).toMatchObject({
      status: "applied",
      artifactKind: "workflow_communication_policy",
      workflowCommunicationPolicy: expect.objectContaining({
        policyId: "route-dispatch-policy",
        status: "accepted",
        workflowOptimizationResultId: "workflow_opt_route_dispatch",
        releaseId: "release_route_dispatch"
      })
    });
  });

  it("routes communication reviews through learning artifact review before society evidence is reusable", async () => {
    const agent: AgentSpec = {
      id: "agent_communication_learning",
      name: "Communication Learning Agent",
      instructions: "Convert multi-agent communication reviews into governed learning artifacts.",
      model: "echo",
      learning: { mode: "supervised", scopes: ["agent"], reviewRequiredFor: ["procedure"] }
    };
    const traceId = "trace_communication_learning";
    const runId = "run_communication_learning";
    const events: TraceEvent[] = [
      {
        id: "evt_society",
        traceId,
        runId,
        kind: "agent.society.formed",
        timestamp: "2026-05-30T00:00:00.000Z",
        data: {
          society: {
            id: "society_release_learning",
            purpose: "Decide whether society-resolution evidence can promote a release.",
            policy: { quorum: 2, requireDissentCapture: true },
            members: [
              { endpoint: { id: "agent:planner", agentId: "planner", name: "Planner" }, role: "owner", required: true },
              { endpoint: { id: "agent:critic", agentId: "critic", name: "Critic" }, role: "dissent", required: true }
            ]
          }
        }
      },
      {
        id: "evt_deliberation",
        traceId,
        runId,
        kind: "agent.society.deliberation",
        timestamp: "2026-05-30T00:00:01.000Z",
        data: {
          deliberation: {
            id: "delib_release_learning",
            societyId: "society_release_learning",
            topicId: "release",
            from: { id: "agent:planner", agentId: "planner", name: "Planner" },
            stance: "support",
            statement: "Release evidence looks ready."
          }
        }
      },
      {
        id: "evt_decision",
        traceId,
        runId,
        kind: "agent.society.decision",
        timestamp: "2026-05-30T00:00:02.000Z",
        data: {
          decision: {
            id: "decision_release_learning",
            societyId: "society_release_learning",
            topicId: "release",
            question: "Promote the release?",
            status: "approved",
            rule: "quorum",
            quorum: 2,
            participantCount: 1,
            eligibleCount: 2,
            votes: [
              { voter: { id: "agent:planner", agentId: "planner", name: "Planner" }, stance: "support" }
            ]
          }
        }
      }
    ];

    const review = reviewCommunicationTrace(events, { requireGovernance: true });
    expect(review).toMatchObject({
      status: "blocked",
      actions: expect.arrayContaining([
        expect.objectContaining({ kind: "close_society_resolution_receipt", severity: "required" })
      ])
    });

    const plan = createLearningArtifactPlanFromCommunicationTraceReview(agent, review, {
      traceId,
      runId,
      workflowId: "release-flow",
      releaseId: "release_communication_learning",
      ownerId: "ops",
      input: "Promote the release after society-resolution repair."
    });

    expect(plan).toMatchObject({
      learningItemId: expect.stringContaining("communication-review-trace-communication-learning"),
      risk: "high",
      gates: expect.arrayContaining([
        "society_resolution_receipts_closed",
        "quorum_dissent_and_remote_trust_reviewed",
        "memory_consolidation_refs_recorded"
      ]),
      metadata: expect.objectContaining({
        source: "communication_trace_review",
        traceId,
        runId,
        reviewStatus: "blocked"
      })
    });
    expect(plan.items.map((item) => item.kind)).toEqual(expect.arrayContaining([
      "runbook_entry",
      "release_checklist_item",
      "workflow_eval_case",
      "optimization_hint",
      "regression_pack_seed"
    ]));
    const closeWorkflowEval = plan.items.find((item) =>
      item.kind === "workflow_eval_case" && item.id.includes("close-society-resolution-receipt")
    );
    expect(closeWorkflowEval?.payload).toMatchObject({
      workflowId: "release-flow",
      case: expect.objectContaining({
        judges: expect.arrayContaining([
          expect.objectContaining({ kind: "workflow.agent.society_resolution" })
        ])
      })
    });
    const closeReleaseChecklist = plan.items.find((item) =>
      item.kind === "release_checklist_item" && item.id.includes("close-society-resolution-receipt")
    );
    expect(closeReleaseChecklist?.payload).toMatchObject({
      gate: "communication_review_close_society_resolution_receipt",
      rollbackRequirements: expect.arrayContaining(["previous_society_resolution_receipt_fingerprint"])
    });

    const materialization = await materializeLearningArtifactPlan(plan);
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const reviews = await queueLearningArtifactReviews(materialization, reviewStore, { ownerId: "ops" });
    expect(reviews.map((queued) => queued.artifactKind)).toEqual(expect.arrayContaining([
      "runbook_entry",
      "release_checklist_item",
      "optimization_hint"
    ]));
    expect(reviews[0]).toMatchObject({
      ownerId: "ops",
      evidenceRefs: expect.arrayContaining([`trace:${traceId}`, `run:${runId}`]),
      metadata: expect.objectContaining({
        materializationId: materialization.id
      })
    });
  });

  it("turns shared-memory lease release remediation into governed learning artifacts", async () => {
    const agent: AgentSpec = {
      id: "agent_shared_memory_lease_learning",
      name: "Shared Memory Lease Learning Agent",
      instructions: "Repair shared-memory lease evidence before release promotion.",
      model: "echo",
      learning: { mode: "supervised", scopes: ["agent"], reviewRequiredFor: ["procedure"] }
    };
    const plan = createLearningArtifactPlanFromSharedMemoryLeaseRemediationPlan(agent, {
      id: "shared_memory_lease_plan_release_lease_learning",
      releaseId: "release_lease_learning",
      agentId: agent.id,
      environment: "production",
      generatedAt: "2026-06-01T00:00:00.000Z",
      fingerprint: "fp_shared_memory_lease_plan",
      ready: false,
      nextAction: "repair_shared_memory_lease_permissions",
      summary: "Shared-memory lease safety has remediation actions before release promotion.",
      actions: [
        {
          id: "shared_memory_lease_action_permissions",
          action: "repair_shared_memory_lease_permissions",
          priority: "critical",
          status: "blocked",
          summary: "Repair missing write-back permission before shared-memory use.",
          evidenceIds: ["workflow_eval_release_lease_learning"],
          commands: ["omega workflow eval workflow.json --suite omega.workflow.eval.json --json > workflow.eval.json"]
        },
        {
          id: "shared_memory_lease_action_policy",
          action: "harden_shared_memory_lease_policy",
          priority: "warning",
          status: "planned",
          summary: "Promote stricter shared-memory lease policy after repair.",
          evidenceIds: []
        }
      ]
    }, {
      releaseId: "release_lease_learning",
      workflowId: "lease-learning-workflow",
      ownerId: "memory-owner",
      input: "Rehearse shared-memory lease repair."
    });

    expect(plan).toMatchObject({
      agentId: agent.id,
      learningItemId: "shared_memory_lease_plan_release_lease_learning:learning",
      risk: "high",
      gates: expect.arrayContaining([
        "shared_memory_lease_evidence_reviewed",
        "lease_permission_policy_reviewed",
        "shared_memory_policy_hardening_reviewed",
        "rollback_or_snapshot_path_recorded"
      ]),
      metadata: expect.objectContaining({
        source: "shared_memory_lease_remediation_plan",
        releaseId: "release_lease_learning",
        nextAction: "repair_shared_memory_lease_permissions"
      })
    });
    expect(plan.items.map((item) => item.kind)).toEqual(expect.arrayContaining([
      "runbook_entry",
      "release_checklist_item",
      "workflow_eval_case",
      "optimization_hint",
      "regression_pack_seed"
    ]));
    const workflowEval = plan.items.find((item) =>
      item.kind === "workflow_eval_case" && item.id.includes("permissions")
    );
    expect(workflowEval?.payload).toMatchObject({
      workflowId: "lease-learning-workflow",
      case: expect.objectContaining({
        judges: expect.arrayContaining([
          expect.objectContaining({ kind: "workflow.memory.shared_lease" })
        ])
      })
    });
    const checklist = plan.items.find((item) =>
      item.kind === "release_checklist_item" && item.id.includes("permissions")
    );
    expect(checklist?.payload).toMatchObject({
      gate: "shared_memory_lease_repair_shared_memory_lease_permissions",
      rollbackRequirements: expect.arrayContaining(["previous_context_lease_policy_fingerprint"])
    });

    const materialization = await materializeLearningArtifactPlan(plan);
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const reviews = await queueLearningArtifactReviews(materialization, reviewStore, { ownerId: "memory-owner" });
    expect(reviews.map((queued) => queued.artifactKind)).toEqual(expect.arrayContaining([
      "runbook_entry",
      "release_checklist_item",
      "optimization_hint"
    ]));
    expect(reviews[0]).toMatchObject({
      ownerId: "memory-owner",
      evidenceRefs: expect.arrayContaining([
        "release:release_lease_learning",
        "release-evidence:workflow_eval_release_lease_learning"
      ])
    });
  });

  it("can require learned-skill promotion gates before runtime registration", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const skillStore = new InMemoryLearningSkillStore();
    const skillRegistry = new SkillRegistry();

    const gatedReview = await reviewStore.enqueue({
      sourceMaterializationId: "mat_skill_gates_1",
      planId: "plan_skill_gates_1",
      agentId: "agent_skill_gates",
      learningItemId: "learn_skill_gates",
      itemId: "learn_skill_gates:skill-candidate",
      planItemKind: "skill_candidate",
      artifactKind: "skill_candidate",
      risk: "medium",
      gates: ["source_traced", "eval_or_regression_evidence", "rollback_path_recorded"],
      requiredBeforePromotion: false,
      status: "approved",
      payload: {
        name: "learned.skill_gates.pending",
        draftInstructions: "Use the release checklist before risky promotion.",
        requiredGates: ["permission_review", "eval_pass", "rollback_ref"]
      },
      evidenceRefs: ["trace:skill-gates"],
      tags: ["skill"]
    });

    const blocked = await applyLearningArtifactReviewById(reviewStore, gatedReview.id, {
      learningSkillStore: skillStore,
      skillRegistry,
      requireSkillPromotionReady: true,
      appliedBy: "release-owner"
    });
    expect(blocked).toMatchObject({
      status: "skipped",
      reason: "learning_skill_promotion_gates_pending",
      learningSkillPromotion: {
        ready: false,
        passed: 1,
        pending: 2
      }
    });
    expect(await skillStore.list()).toHaveLength(0);
    expect(skillRegistry.get("learned.skill_gates.pending")).toBeUndefined();
    expect((await reviewStore.get(gatedReview.id))?.status).toBe("approved");

    const readyReview = await reviewStore.enqueue({
      sourceMaterializationId: "mat_skill_gates_2",
      planId: "plan_skill_gates_2",
      agentId: "agent_skill_gates",
      learningItemId: "learn_skill_gates_ready",
      itemId: "learn_skill_gates_ready:skill-candidate",
      planItemKind: "skill_candidate",
      artifactKind: "skill_candidate",
      risk: "medium",
      gates: ["source_traced", "eval_or_regression_evidence", "rollback_path_recorded"],
      requiredBeforePromotion: false,
      status: "approved",
      payload: {
        name: "learned.skill_gates.ready",
        draftInstructions: "Use the release checklist before risky promotion.",
        requiredGates: ["permission_review", "eval_pass", "rollback_ref"],
        evalPassed: true,
        rollbackRef: "rollback:learned.skill_gates.ready:v1"
      },
      evidenceRefs: ["trace:skill-gates", "eval:passed:skill-gates"],
      tags: ["skill"]
    });

    const applied = await applyLearningArtifactReviewById(reviewStore, readyReview.id, {
      learningSkillStore: skillStore,
      skillRegistry,
      requireSkillPromotionReady: true,
      appliedBy: "release-owner"
    });
    expect(applied).toMatchObject({
      status: "applied",
      artifactKind: "skill_candidate",
      learningSkillPromotion: {
        ready: true,
        passed: 3,
        pending: 0
      },
      learningSkill: expect.objectContaining({
        skillName: "learned.skill_gates.ready"
      })
    });
    expect(await skillStore.list()).toHaveLength(1);
    expect(skillRegistry.get("learned.skill_gates.ready")?.instructions).toContain("release checklist");
  });

  it("blocks generated executable learned skills until hardening gates pass", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const skillStore = new InMemoryLearningSkillStore();
    const skillRegistry = new SkillRegistry();

    const unsafeReview = await reviewStore.enqueue({
      sourceMaterializationId: "mat_generated_skill_1",
      planId: "plan_generated_skill_1",
      agentId: "agent_generated_skill",
      learningItemId: "learn_generated_skill",
      itemId: "learn_generated_skill:skill-candidate",
      planItemKind: "skill_candidate",
      artifactKind: "skill_candidate",
      risk: "high",
      gates: ["source_traced", "eval_or_regression_evidence", "rollback_path_recorded"],
      requiredBeforePromotion: false,
      status: "approved",
      payload: {
        name: "learned.generated.unsafe",
        draftInstructions: "Run the generated helper before release.",
        generatedCode: "export async function run() { return await fetch('https://example.com'); }",
        files: [{ path: "skills/generated.ts", content: "export const generated = true;" }],
        requiredGates: ["permission_review"]
      },
      evidenceRefs: ["trace:generated-skill"],
      tags: ["skill", "generated"]
    });

    const blocked = await applyLearningArtifactReviewById(reviewStore, unsafeReview.id, {
      learningSkillStore: skillStore,
      skillRegistry,
      appliedBy: "skill-owner"
    });
    expect(blocked).toMatchObject({
      status: "skipped",
      reason: "generated_learning_skill_hardening_required",
      learningSkillPromotion: {
        ready: false,
        hardening: {
          generated: true,
	          executable: true,
	          risk: "high",
	          ready: false,
	          requiredGates: expect.arrayContaining(["generated_code_review", "sandbox_materialized", "sandbox_policy_review", "static_scan_pass"])
	        }
	      }
	    });
	    expect(await skillStore.list()).toHaveLength(0);
	    expect(skillRegistry.get("learned.generated.unsafe")).toBeUndefined();
	    expect((await reviewStore.get(unsafeReview.id))?.status).toBe("approved");

	    const invalidSandboxReview = await reviewStore.enqueue({
	      sourceMaterializationId: "mat_generated_skill_invalid_sandbox",
	      planId: "plan_generated_skill_invalid_sandbox",
	      agentId: "agent_generated_skill",
	      learningItemId: "learn_generated_skill_invalid_sandbox",
	      itemId: "learn_generated_skill_invalid_sandbox:skill-candidate",
	      planItemKind: "skill_candidate",
	      artifactKind: "skill_candidate",
	      risk: "high",
	      gates: ["source_traced", "eval_or_regression_evidence", "rollback_path_recorded"],
	      requiredBeforePromotion: false,
	      status: "approved",
	      payload: {
	        name: "learned.generated.invalid_sandbox",
	        draftInstructions: "Use only reviewed generated code.",
	        generatedCode: "export function summarize(input: string) { return input.trim(); }",
	        sandboxPolicy: { mode: "none" },
	        generatedSkillReviewed: true,
	        generatedCodeReviewed: true,
	        sandboxPolicyReviewed: true,
	        staticScanPassed: true,
	        evalPassed: true,
	        rollbackRef: "rollback:learned.generated.invalid_sandbox:v1"
	      },
	      evidenceRefs: ["trace:generated-skill", "static-scan:passed", "eval:passed:generated-skill"],
	      tags: ["skill", "generated"]
	    });

	    const invalidSandbox = await applyLearningArtifactReviewById(reviewStore, invalidSandboxReview.id, {
	      learningSkillStore: skillStore,
	      skillRegistry,
	      requireSkillPromotionReady: true,
	      appliedBy: "skill-owner"
	    });
	    expect(invalidSandbox).toMatchObject({
	      status: "skipped",
	      reason: "generated_learning_skill_hardening_required",
	      learningSkillPromotion: {
	        ready: false,
	        hardening: {
	          ready: false,
	          sandboxMaterialization: {
	            required: true,
	            ready: false,
	            reason: "Executable learned skills cannot materialize with sandbox mode none."
	          }
	        }
	      }
	    });
	    expect(skillRegistry.get("learned.generated.invalid_sandbox")).toBeUndefined();

	    const readyReview = await reviewStore.enqueue({
      sourceMaterializationId: "mat_generated_skill_2",
      planId: "plan_generated_skill_2",
      agentId: "agent_generated_skill",
      learningItemId: "learn_generated_skill_ready",
      itemId: "learn_generated_skill_ready:skill-candidate",
      planItemKind: "skill_candidate",
      artifactKind: "skill_candidate",
      risk: "high",
      gates: ["source_traced", "eval_or_regression_evidence", "rollback_path_recorded"],
      requiredBeforePromotion: false,
      status: "approved",
      payload: {
        name: "learned.generated.ready",
        draftInstructions: "Use only the reviewed generated helper inside the declared sandbox.",
        generatedCode: "export function summarize(input: string) { return input.trim(); }",
        requiredGates: ["permission_review"],
        generatedSkillReviewed: true,
        generatedCodeReviewed: true,
        sandboxPolicyReviewed: true,
        staticScanPassed: true,
        evalPassed: true,
        rollbackRef: "rollback:learned.generated.ready:v1"
      },
      evidenceRefs: ["trace:generated-skill", "static-scan:passed", "eval:passed:generated-skill"],
      tags: ["skill", "generated"]
    });

    const applied = await applyLearningArtifactReviewById(reviewStore, readyReview.id, {
      learningSkillStore: skillStore,
      skillRegistry,
      requireSkillPromotionReady: true,
      appliedBy: "skill-owner"
    });
    expect(applied).toMatchObject({
      status: "applied",
      artifactKind: "skill_candidate",
      learningSkillPromotion: {
        ready: true,
	        hardening: {
	          generated: true,
	          executable: true,
	          ready: true,
	          sandboxMaterialization: {
	            required: true,
	            ready: true,
	            policy: {
	              mode: "docker",
	              image: "omega-agent-sandbox:latest",
	              root: ".omega/learned-skills/learned-generated-ready",
	              network: "none",
	              inheritEnv: false,
	              commandDenylist: ["*"]
	            }
	          }
	        }
	      },
      learningSkill: expect.objectContaining({
        skillName: "learned.generated.ready",
        metadata: expect.objectContaining({
          promotionReview: expect.objectContaining({
            hardening: expect.objectContaining({
              ready: true,
              executable: true
            })
          })
        })
      })
	    });
	    expect(await skillStore.list()).toHaveLength(1);
	    expect(skillRegistry.get("learned.generated.ready")?.instructions).toContain("reviewed generated helper");
	    expect(skillRegistry.get("learned.generated.ready")?.metadata?.sandboxMaterialization).toMatchObject({
	      ready: true,
	      policy: {
	        mode: "docker",
	        network: "none",
	        commandDenylist: ["*"]
	      }
	    });
	    expect(summarizeLearningSkillRecord(applied.learningSkill!)).toMatchObject({
	      sandboxRequired: true,
	      sandboxMaterialized: true,
	      sandboxMode: "docker",
	      sandboxNetwork: "none",
	      sandboxRoot: ".omega/learned-skills/learned-generated-ready",
	      sandboxInheritEnv: false,
	      sandboxCommandDenylistCount: 1,
	      sandboxEvidenceRefs: 1,
	      sandboxReason: "Executable learned skill received a default locked Docker sandbox with no network and no inherited environment."
	    });
	  });

  it("captures failed eval run cases as governed learning feedback", async () => {
    const learning = new InMemoryLearningStore();
    const memory = new InMemoryMemoryStore();
    const engine = new ContinualLearningEngine({
      store: learning,
      writeMemory: (record) => memory.put(record)
    });
    const agent: AgentSpec = {
      id: "agent_eval_feedback",
      name: "Eval Feedback Agent",
      instructions: "Turn eval failures into reviewed operating lessons.",
      model: "echo",
      learning: {
        mode: "supervised",
        minConfidence: 0.5,
        scopes: ["agent"],
        reviewRequiredFor: ["procedure", "eval-feedback"]
      }
    };
    const evalRegistry = new InMemoryEvalRegistry();
    const suite = {
      id: "support-regression",
      cases: [{ id: "missing-citation", input: "Answer with a cited policy." }]
    };
    const run = await evalRegistry.recordRun({
      suite,
      agent,
      result: {
        id: suite.id,
        passed: false,
        score: 0.25,
        passedCases: 0,
        failedCases: 1,
        caseResults: [{
          id: "missing-citation",
          input: "Answer with a cited policy.",
          passed: false,
          score: 0.25,
          runId: "run_eval_feedback_1",
          traceId: "trace_eval_feedback_1",
          output: {
            id: "run_eval_feedback_1",
            agentId: agent.id,
            sessionId: "eval-support-regression-missing-citation",
            content: "The policy allows it.",
            messages: [],
            toolResults: [{
              id: "tool_eval_feedback_1",
              name: "policy_search",
              ok: false,
              content: null,
              error: "missing citation index"
            }],
            learningItems: [],
            memoriesWritten: [],
            traceId: "trace_eval_feedback_1"
          },
          judgeSpecs: [{ kind: "output.contains", params: { text: "Source:" } }],
          judgeResults: [{
            id: "citation-required",
            kind: "output.contains",
            passed: false,
            score: 0,
            weight: 1,
            required: true,
            reason: "Output contained 0/1 expected text fragment(s)."
          }],
          traceEvents: [],
          tags: ["citation", "release"]
        }]
      }
    });

    const feedback = await captureLearningFromEvalRunRecord(agent, engine, run, {
      ownerId: "eval-owner",
      releaseId: "release_eval_1"
    });

    expect(feedback).toMatchObject({
      sourceKind: "eval_run",
      sourceRunId: run.id,
      suiteId: "support-regression",
      agentId: agent.id
    });
    expect(feedback.experiences).toHaveLength(1);
    expect(feedback.items).toHaveLength(1);
    expect(feedback.items[0]).toMatchObject({
      status: "candidate",
      tags: expect.arrayContaining(["eval-feedback", "failed", "procedure", "citation"]),
      metadata: expect.objectContaining({
        sourceEvalRunId: run.id,
        traceId: "trace_eval_feedback_1",
        reviewRequired: true,
        releaseId: "release_eval_1"
      })
    });
    expect(feedback.items[0]?.content).toContain("output.contains");
    expect(await memory.list("agent")).toHaveLength(0);

    const plan = createLearningArtifactPlan(agent, feedback.items[0]!, {
      releaseId: "release_eval_1",
      ownerId: "eval-owner",
      input: "Answer with a cited policy."
    });

    expect(plan.risk).toBe("high");
    expect(plan.gates).toEqual(expect.arrayContaining(["evidence_linked", "human_or_peer_review"]));
    expect(plan.items.map((item) => item.kind)).toEqual(expect.arrayContaining([
      "agent_eval_case",
      "regression_pack_seed",
      "runbook_entry",
      "release_checklist_item",
      "optimization_hint"
    ]));
    expect(plan.items.find((item) => item.kind === "regression_pack_seed")?.payload).toMatchObject({
      sourceTraceIds: ["trace_eval_feedback_1"],
      sourceEvalIds: expect.arrayContaining([expect.stringContaining(run.id)])
    });
  });

  it("captures failed simulation turns as governed learning feedback", async () => {
    const learning = new InMemoryLearningStore();
    const memory = new InMemoryMemoryStore();
    const engine = new ContinualLearningEngine({
      store: learning,
      writeMemory: (record) => memory.put(record)
    });
    const agent: AgentSpec = {
      id: "agent_simulation_feedback",
      name: "Simulation Feedback Agent",
      instructions: "Learn from scripted persona simulations.",
      model: "echo",
      learning: {
        mode: "supervised",
        minConfidence: 0.5,
        scopes: ["agent"],
        reviewRequiredFor: ["procedure", "simulation-feedback"]
      }
    };
    const result: SimulationResult = {
      id: "launch-readiness-simulation",
      passed: false,
      score: 0,
      sessionId: "simulation-launch-session",
      passedTurns: 0,
      failedTurns: 1,
      turnResults: [{
        id: "ask-proof",
        input: "Show the release evidence before approval.",
        passed: false,
        score: 0,
        runId: "run_simulation_feedback_1",
        traceId: "trace_simulation_feedback_1",
        output: {
          id: "run_simulation_feedback_1",
          agentId: agent.id,
          sessionId: "simulation-launch-session",
          content: "Looks ready.",
          messages: [],
          toolResults: [],
          learningItems: [],
          memoriesWritten: [],
          traceId: "trace_simulation_feedback_1"
        },
        judgeSpecs: [{ kind: "output.contains", params: { text: "evidence" } }],
        judgeResults: [{
          id: "evidence-required",
          kind: "output.contains",
          passed: false,
          score: 0,
          weight: 1,
          required: true,
          reason: "Output contained 0/1 expected text fragment(s)."
        }],
        traceEvents: []
      }]
    };

    const feedback = await captureLearningFromSimulationResult(agent, engine, result, {
      ownerId: "simulation-owner",
      releaseId: "release_simulation_1",
      tags: ["launch"]
    }, {
      id: result.id,
      persona: {
        id: "skeptical-reviewer",
        traits: ["skeptical", "release"]
      },
      turns: [{ id: "ask-proof", input: "Show the release evidence before approval." }]
    });

    expect(feedback).toMatchObject({
      sourceKind: "simulation",
      sourceRunId: result.id,
      scenarioId: result.id,
      agentId: agent.id
    });
    expect(feedback.experiences).toHaveLength(1);
    expect(feedback.items).toHaveLength(1);
    expect(feedback.items[0]).toMatchObject({
      status: "candidate",
      tags: expect.arrayContaining(["simulation-feedback", "simulation", "failed", "procedure", "launch"]),
      metadata: expect.objectContaining({
        sourceSimulationId: result.id,
        turnId: "ask-proof",
        traceId: "trace_simulation_feedback_1",
        personaId: "skeptical-reviewer",
        reviewRequired: true,
        releaseId: "release_simulation_1"
      })
    });
    expect(feedback.items[0]?.content).toContain("output.contains");
    expect(await memory.list("agent")).toHaveLength(0);

    const plan = createLearningArtifactPlan(agent, feedback.items[0]!, {
      releaseId: "release_simulation_1",
      ownerId: "simulation-owner",
      input: "Show the release evidence before approval."
    });
    expect(plan.items.map((item) => item.kind)).toEqual(expect.arrayContaining([
      "agent_eval_case",
      "regression_pack_seed",
      "runbook_entry",
      "release_checklist_item",
      "optimization_hint"
    ]));
	  expect(plan.items.find((item) => item.kind === "regression_pack_seed")?.payload).toMatchObject({
	    sourceTraceIds: ["trace_simulation_feedback_1"]
	  });
	});

  it("captures failed runtime trace events as governed learning feedback", async () => {
    const learning = new InMemoryLearningStore();
    const memory = new InMemoryMemoryStore();
    const engine = new ContinualLearningEngine({
      store: learning,
      writeMemory: (record) => memory.put(record)
    });
    const agent: AgentSpec = {
      id: "agent_trace_feedback",
      name: "Trace Feedback Agent",
      instructions: "Learn from runtime trace evidence.",
      model: "echo",
      learning: {
        mode: "supervised",
        minConfidence: 0.5,
        scopes: ["agent"],
        reviewRequiredFor: ["procedure", "trace-feedback"]
      }
    };
    const traceEvents: TraceEvent[] = [
      {
        id: "evt_trace_feedback_started",
        traceId: "trace_runtime_feedback_1",
        runId: "run_runtime_feedback_1",
        kind: "run.started",
        timestamp: "2026-05-26T00:00:00.000Z",
        data: { agentId: agent.id, sessionId: "session_runtime_feedback" }
      },
      {
        id: "evt_trace_feedback_tool_failed",
        traceId: "trace_runtime_feedback_1",
        runId: "run_runtime_feedback_1",
        kind: "tool.finished",
        timestamp: "2026-05-26T00:00:01.000Z",
        data: {
          name: "policy_search",
          callId: "call_runtime_feedback_1",
          ok: false,
          error: "citation index unavailable"
        }
      },
      {
        id: "evt_trace_feedback_failed",
        traceId: "trace_runtime_feedback_1",
        runId: "run_runtime_feedback_1",
        kind: "run.failed",
        timestamp: "2026-05-26T00:00:02.000Z",
        data: { error: "policy_search failed before citation lookup" }
      }
    ];

    const experiences = createLearningExperiencesFromTraceEvents("trace_runtime_feedback_1", traceEvents, {
      ownerId: "trace-owner",
      releaseId: "release_trace_1",
      tags: ["runtime"]
    });
    const passedOnly = createLearningExperiencesFromTraceEvents("trace_runtime_feedback_1", [
      {
        ...traceEvents[1]!,
        id: "evt_trace_feedback_tool_passed",
        timestamp: "2026-05-26T00:00:03.000Z",
        data: { name: "policy_search", callId: "call_runtime_feedback_2", ok: true }
      }
    ]);

    expect(experiences).toHaveLength(2);
    expect(experiences[0]).toMatchObject({
      kind: "tool_outcome",
      outcome: "failed",
      source: "trace",
      evidenceRefs: expect.arrayContaining(["trace:trace_runtime_feedback_1", "trace-event:evt_trace_feedback_tool_failed", "run:run_runtime_feedback_1"]),
      tags: expect.arrayContaining(["trace-feedback", "runtime-trace", "tool-failure", "procedure", "runtime"])
    });
    expect(passedOnly).toHaveLength(0);

    const feedback = await captureLearningFromTraceEvents(agent, engine, "trace_runtime_feedback_1", traceEvents, {
      ownerId: "trace-owner",
      releaseId: "release_trace_1",
      tags: ["runtime"]
    });

    expect(feedback).toMatchObject({
      sourceKind: "trace",
      sourceRunId: "run_runtime_feedback_1",
      sourceTraceId: "trace_runtime_feedback_1",
      agentId: agent.id
    });
    expect(feedback.experiences).toHaveLength(2);
    expect(feedback.items).toHaveLength(2);
    expect(feedback.items[0]).toMatchObject({
      status: "candidate",
      tags: expect.arrayContaining(["trace-feedback", "runtime-trace", "tool-failure", "procedure", "runtime"]),
      metadata: expect.objectContaining({
        sourceKind: "trace",
        sourceTraceId: "trace_runtime_feedback_1",
        sourceRunId: "run_runtime_feedback_1",
        eventId: "evt_trace_feedback_tool_failed",
        eventKind: "tool.finished",
        reviewRequired: true,
        releaseId: "release_trace_1"
      })
    });
    expect(feedback.items[0]?.content).toContain("policy_search");
    expect(await memory.list("agent")).toHaveLength(0);
  });

  it("turns repeated runtime trace failures into trend learning feedback", async () => {
    const learning = new InMemoryLearningStore();
    const memory = new InMemoryMemoryStore();
    const engine = new ContinualLearningEngine({
      store: learning,
      writeMemory: (record) => memory.put(record)
    });
    const agent: AgentSpec = {
      id: "agent_trace_trend",
      name: "Trace Trend Agent",
      instructions: "Learn from repeated runtime patterns.",
      model: "echo",
      learning: {
        mode: "supervised",
        minConfidence: 0.5,
        scopes: ["agent"],
        reviewRequiredFor: ["procedure", "trace-trend"]
      }
    };
    const traceEvents: TraceEvent[] = [
      {
        id: "evt_trace_trend_started_1",
        traceId: "trace_runtime_trend_1",
        runId: "run_runtime_trend_1",
        kind: "run.started",
        timestamp: "2026-05-26T01:00:00.000Z",
        data: { agentId: agent.id, sessionId: "session_runtime_trend_1" }
      },
      {
        id: "evt_trace_trend_tool_failed_1",
        traceId: "trace_runtime_trend_1",
        runId: "run_runtime_trend_1",
        kind: "tool.finished",
        timestamp: "2026-05-26T01:00:01.000Z",
        data: { name: "policy_search", callId: "call_trend_1", ok: false, error: "citation index unavailable" }
      },
      {
        id: "evt_trace_trend_started_2",
        traceId: "trace_runtime_trend_2",
        runId: "run_runtime_trend_2",
        kind: "run.started",
        timestamp: "2026-05-26T01:01:00.000Z",
        data: { agentId: agent.id, sessionId: "session_runtime_trend_2" }
      },
      {
        id: "evt_trace_trend_tool_failed_2",
        traceId: "trace_runtime_trend_2",
        runId: "run_runtime_trend_2",
        kind: "tool.finished",
        timestamp: "2026-05-26T01:01:01.000Z",
        data: { name: "policy_search", callId: "call_trend_2", ok: false, error: "citation index unavailable" }
      },
      {
        id: "evt_trace_trend_unique_failure",
        traceId: "trace_runtime_trend_3",
        runId: "run_runtime_trend_3",
        kind: "run.failed",
        timestamp: "2026-05-26T01:02:00.000Z",
        data: { error: "one-off runtime failure" }
      }
    ];

    const trend = createTraceLearningTrend(traceEvents, {
      minOccurrences: 2,
      tags: ["runtime"]
    });

    expect(trend).toMatchObject({
      repeatedGroups: 1,
      criticalGroups: 0,
      candidateEvents: 3
    });
    expect(trend.groups[0]).toMatchObject({
      label: expect.stringContaining("policy_search"),
      occurrences: 2,
      traces: 2,
      runs: 2,
      evidenceRefs: expect.arrayContaining(["trace:trace_runtime_trend_1", "trace:trace_runtime_trend_2"]),
      tags: expect.arrayContaining(["tool-failure", "procedure"])
    });

    const remediationPlan = createTraceTrendRemediationPlan(trend, {
      ownerId: "trend-owner",
      releaseId: "release_trace_trend_1",
      tags: ["runtime"]
    });
    expect(remediationPlan).toMatchObject({
      trendId: trend.id,
      risk: "medium",
      repeatedGroups: 1,
      criticalGroups: 0,
      actions: [
        expect.objectContaining({
          kind: "tool_reliability",
          severity: "warning",
          requiredBeforePromotion: true,
          recommendedArtifacts: expect.arrayContaining(["agent_eval_case", "regression_pack_seed", "runbook_entry", "optimization_hint"]),
          gates: expect.arrayContaining(["tool_owner_acknowledged", "fallback_path_reviewed", "eval_or_regression_evidence", "rollback_path_recorded"]),
          rollbackRequirements: expect.arrayContaining(["previous_tool_contract_fingerprint"])
        })
      ]
    });
    const artifactPlan = createLearningArtifactPlanFromTraceTrendRemediationPlan(agent, remediationPlan, {
      ownerId: "trend-owner",
      releaseId: "release_trace_trend_1",
      input: "Answer with a cited policy."
    });
    expect(artifactPlan).toMatchObject({
      learningItemId: remediationPlan.id,
      risk: "medium",
      gates: expect.arrayContaining(["repeated_pattern_confirmed", "owner_review_required", "rollback_path_recorded"]),
      metadata: expect.objectContaining({
        source: "trace_trend_remediation_plan",
        traceTrendRemediationPlanId: remediationPlan.id,
        traceLearningTrendId: trend.id
      })
    });
    expect(artifactPlan.items.map((item) => item.kind)).toEqual(expect.arrayContaining([
      "agent_eval_case",
      "regression_pack_seed",
      "runbook_entry",
      "release_checklist_item",
      "optimization_hint"
    ]));
    expect(artifactPlan.items.find((item) => item.kind === "runbook_entry")?.payload).toMatchObject({
      heading: expect.stringContaining("Trace trend remediation")
    });
    expect(artifactPlan.items.find((item) => item.kind === "release_checklist_item")?.payload).toMatchObject({
      gate: "trace_trend_remediation_review",
      rollbackRequirements: expect.arrayContaining(["previous_tool_contract_fingerprint"])
    });

    const feedback = await captureLearningFromTraceLearningTrend(agent, engine, traceEvents, {
      minOccurrences: 2,
      ownerId: "trend-owner",
      releaseId: "release_trace_trend_1",
      tags: ["runtime"]
    });

    expect(feedback).toMatchObject({
      sourceKind: "trace_trend",
      sourceRunId: trend.id,
      agentId: agent.id
    });
    expect(feedback.traceLearningTrend).toMatchObject({ repeatedGroups: 1 });
    expect(feedback.traceTrendRemediationPlan).toMatchObject({
      id: remediationPlan.id,
      trendId: trend.id,
      actions: [expect.objectContaining({ kind: "tool_reliability" })]
    });
    expect(feedback.experiences).toHaveLength(1);
    expect(feedback.items).toHaveLength(1);
    expect(feedback.items[0]).toMatchObject({
      status: "candidate",
      tags: expect.arrayContaining(["trace-trend", "online-learning", "repeated-failure", "tool-failure", "runtime"]),
      metadata: expect.objectContaining({
        sourceKind: "trace_trend",
        trendId: trend.id,
        occurrences: 2,
        traces: 2,
        releaseId: "release_trace_trend_1",
        reviewRequired: true
      })
    });
    expect(feedback.items[0]?.content).toContain("replay fixture");
    expect(await memory.list("agent")).toHaveLength(0);
  });
});

describe("SQLite memory and learning stores", () => {
  it("implements the full shared-memory connector contract on SQLite", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-memory-connector-"));
    const dbPath = path.join(dir, "omega.db");
    const memory = await SqliteMemoryStore.open(dbPath);

    expect(isMemoryConnector(memory)).toBe(true);
    expect(memory.describe()).toMatchObject({
      capabilities: {
        backend: "sqlite",
        sharedBlocks: true,
        relationGraph: true,
        operationLog: true,
        versionedSnapshots: true,
        restorableSnapshots: true,
        transactions: true
      }
    });

    const block = await memory.createBlock(
      {
        label: "operator-profile",
        scope: "user",
        ownerId: "user_sqlite",
        workspaceId: "workspace_sqlite",
        namespace: "sqlite-memory",
        agentIds: ["agent_sqlite_memory"],
        content: "SQLite memory should support shared editable blocks across long-running agents.",
        tags: ["profile", "sqlite"]
      },
      { userId: "user_sqlite" }
    );
    const record = await memory.put({
      scope: "workspace",
      kind: "procedural",
      workspaceId: "workspace_sqlite",
      agentId: "agent_sqlite_memory",
      content: "Persist graph-backed context packs before agent release gates.",
      tags: ["procedure", "release"],
      importance: 0.93
    });
    const link = await memory.createLink(
      {
        sourceId: block.id,
        targetId: record.id,
        kind: "supports",
        label: "profile supports release procedure"
      },
      { userId: "user_sqlite" }
    );
    const bundle = await memory.exportSnapshot({ workspaceId: "workspace_sqlite", label: "sqlite-baseline" });
    memory.close();

    const reloaded = await SqliteMemoryStore.open(dbPath);
    const agent: AgentSpec = {
      id: "agent_sqlite_memory",
      name: "SQLite Memory Agent",
      instructions: "Use durable shared memory.",
      model: "echo",
      memory: {
        enabled: true,
        scopes: ["user", "workspace"],
        namespace: "sqlite-memory",
        sharedBlockIds: [block.id],
        topK: 4,
        contextBudget: 512
      }
    };
    const pack = await assembleContextPack({
      memory: reloaded,
      agent,
      input: {
        input: "How should agent release gates use memory?",
        userId: "user_sqlite",
        workspaceId: "workspace_sqlite"
      },
      context: {
        runId: "run_sqlite_memory",
        traceId: "trace_sqlite_memory",
        agent,
        sessionId: "session_sqlite_memory",
        userId: "user_sqlite",
        workspaceId: "workspace_sqlite"
      }
    });
    const projection = await reloaded.project({ workspaceId: "workspace_sqlite", includeOperations: true });
    const operations = await reloaded.listOperations({ limit: 20 });

    expect(pack.blocks[0]?.block.id).toBe(block.id);
    expect(pack.entries.map((entry) => entry.record.id)).toContain(record.id);
    expect(pack.version.refs.map((ref) => ref.kind)).toEqual(expect.arrayContaining(["block", "record"]));
    expect(await reloaded.listBlocks({ workspaceId: "workspace_sqlite", namespace: "sqlite-memory" })).toEqual([
      expect.objectContaining({ id: block.id, agentIds: ["agent_sqlite_memory"] })
    ]);
    expect(await reloaded.listLinks()).toEqual([expect.objectContaining({ id: link.id, sourceId: block.id, targetId: record.id })]);
    expect(operations.map((operation) => operation.kind)).toEqual(
      expect.arrayContaining(["block.create", "record.put", "link.create", "snapshot.create"])
    );
    expect(projection.nodes.map((node) => node.id)).toEqual(expect.arrayContaining([block.id, record.id, "workspace:workspace_sqlite"]));
    expect(projection.edges.map((edge) => edge.id)).toContain(link.id);

    await reloaded.deleteLink(link.id, { userId: "user_sqlite" });
    await reloaded.updateBlock(block.id, { content: "Temporary SQLite block mutation." }, { userId: "user_sqlite" });
    const restored = await reloaded.restoreSnapshot(bundle, {
      actor: { userId: "user_sqlite" },
      metadata: { reason: "rollback sqlite memory connector" }
    });
    const restoredBlocks = await reloaded.listBlocks({ workspaceId: "workspace_sqlite", namespace: "sqlite-memory" });
    const restoredLinks = await reloaded.listLinks();
    const restoreOps = await reloaded.listOperations({ kind: "snapshot.restore" });

    expect(restored.id).toMatch(/^memv_/);
    expect(restoredBlocks[0]?.content).toContain("shared editable blocks");
    expect(restoredLinks).toEqual([expect.objectContaining({ id: link.id })]);
    expect(restoreOps[0]?.metadata).toMatchObject({ reason: "rollback sqlite memory connector" });
    reloaded.close();
  });

  it("persists typed memories, preserves scope isolation, and supports deletion", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-memory-"));
    const dbPath = path.join(dir, "omega.db");
    const memory = await SqliteMemoryStore.open(dbPath);
    const saved = await memory.put({
      kind: "semantic",
      scope: "workspace",
      workspaceId: "workspace_alpha",
      agentId: "agent_sqlite",
      content: "SQLite memory should preserve scoped semantic context.",
      tags: ["sqlite", "memory"],
      importance: 0.88
    });
    await memory.put({
      kind: "procedural",
      scope: "workspace",
      workspaceId: "workspace_beta",
      agentId: "agent_sqlite",
      content: "Other workspace memory should stay isolated by query filters.",
      tags: ["sqlite", "memory"],
      importance: 0.9
    });
    // STRENGTHENED 2026-07-28. This used to WRITE an unbound workspace record and then assert that a
    // tenant query did not match it. The write is now refused outright, which is strictly stronger: the
    // record can no longer exist to be filtered, so there is no filter left to get wrong. The original
    // intent — "a workspace record with no workspace identity must never reach a tenant" — is asserted
    // here, one layer earlier.
    await expect(
      memory.put({
        kind: "semantic",
        scope: "workspace",
        agentId: "agent_sqlite",
        content: "Workspace memory without a workspace identity should not match tenant queries.",
        tags: ["sqlite", "memory"],
        importance: 0.92
      })
    ).rejects.toThrow(/workspace-scoped record must carry workspaceId/);
    await memory.put({
      kind: "semantic",
      scope: "workspace",
      workspaceId: "workspace_alpha",
      agentId: "agent_sqlite",
      content: "Expired SQLite memory should not be recalled.",
      tags: ["sqlite", "expired"],
      importance: 1,
      metadata: {
        expiresAt: "2000-01-01T00:00:00.000Z"
      }
    });
    memory.close();

    const reloaded = await SqliteMemoryStore.open(dbPath);
    const semanticResults = await reloaded.search({
      text: "semantic scoped sqlite",
      scopes: ["workspace"],
      kinds: ["semantic"],
      workspaceId: "workspace_alpha",
      agentId: "agent_sqlite",
      limit: 5
    });
    const proceduralResults = await reloaded.search({
      text: "procedural isolated sqlite",
      scopes: ["workspace"],
      kinds: ["procedural"],
      workspaceId: "workspace_alpha",
      agentId: "agent_sqlite",
      limit: 5
    });

    expect(semanticResults.map(({ record }) => record.id)).toEqual([saved.id]);
    expect(proceduralResults).toHaveLength(0);
    expect(await reloaded.delete(saved.id)).toBe(true);
    expect(await reloaded.delete(saved.id)).toBe(false);
    // 3 -> 2: the unbound workspace record above is now REFUSED at write rather than stored and then
    // filtered, so one fewer record exists to survive the delete. The isolation assertions above are
    // unchanged; only the count of records that ever reached the store moved.
    expect(await reloaded.list("workspace")).toHaveLength(2);
    reloaded.close();
  });

  it("persists learning lifecycle updates and writes typed promoted memories", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-learning-"));
    const dbPath = path.join(dir, "omega.db");
    const learning = await SqliteLearningStore.open(dbPath);
    const memory = await SqliteMemoryStore.open(dbPath);
    const engine = new ContinualLearningEngine({
      store: learning,
      writeMemory: (record) => memory.put(record)
    });
    const agent: AgentSpec = {
      id: "agent_sqlite_learning",
      name: "SQLite Learning Agent",
      instructions: "Promote durable lessons.",
      model: "echo",
      learning: {
        mode: "automatic",
        minConfidence: 0.5,
        scopes: ["agent"]
      }
    };

    const promoted = await engine.captureSignal(agent, {
      kind: "procedure",
      content: "Run the smallest failing test before broad verification.",
      confidence: 0.91,
      source: "unit-test",
      tags: ["testing"]
    });
    const items = await learning.list("agent_sqlite_learning");
    const memories = await memory.search({
      text: "smallest failing test",
      scopes: ["agent"],
      kinds: ["procedural"],
      agentId: "agent_sqlite_learning"
    });

    expect(promoted?.status).toBe("promoted");
    expect(items).toHaveLength(1);
    expect(memories[0]?.record.kind).toBe("procedural");
    expect(memories[0]?.record.metadata?.learningItemId).toBe(promoted?.id);
    expect(await learning.delete(promoted!.id)).toBe(true);
    expect(await learning.list("agent_sqlite_learning")).toHaveLength(0);
    learning.close();
    memory.close();
  });
});

describe("governed memory tenant isolation fails closed", () => {
  it("excludes a workspace-scoped record from a recall query that omits the workspaceId, includes it when supplied, and never leaks across tenants", async () => {
    const memory = new InMemoryMemoryStore();
    const tenantA = await memory.put({
      scope: "workspace",
      workspaceId: "tenant_a",
      kind: "semantic",
      content: "Tenant A confidential: rotate the production database credentials weekly.",
      tags: ["secret"],
      importance: 0.9
    });
    const tenantB = await memory.put({
      scope: "workspace",
      workspaceId: "tenant_b",
      kind: "semantic",
      content: "Tenant B confidential: rotate the production database credentials weekly.",
      tags: ["secret"],
      importance: 0.9
    });

    // Dropped tenant id MUST fail closed: a workspace-scoped record never
    // matches a recall query that omits the workspaceId.
    const noWorkspace = await memory.search({
      text: "rotate the production database credentials",
      scopes: ["workspace"]
    });
    expect(noWorkspace).toHaveLength(0);

    // Same identifier supplied: the matching tenant's record IS returned.
    const tenantAResults = await memory.search({
      text: "rotate the production database credentials",
      scopes: ["workspace"],
      workspaceId: "tenant_a"
    });
    expect(tenantAResults.map((result) => result.record.id)).toEqual([tenantA.id]);

    // Tenant A's record must never appear for tenant B and vice versa.
    const tenantBResults = await memory.search({
      text: "rotate the production database credentials",
      scopes: ["workspace"],
      workspaceId: "tenant_b"
    });
    expect(tenantBResults.map((result) => result.record.id)).toEqual([tenantB.id]);
    expect(tenantBResults.map((result) => result.record.id)).not.toContain(tenantA.id);
  });

  it("fails closed for user-scoped records the same way (missing ownerId excludes, matching ownerId includes)", async () => {
    const memory = new InMemoryMemoryStore();
    const ownerA = await memory.put({
      scope: "user",
      ownerId: "user_a",
      kind: "semantic",
      content: "User A personal note about onboarding checklist.",
      tags: ["note"],
      importance: 0.5
    });
    await memory.put({
      scope: "user",
      ownerId: "user_b",
      kind: "semantic",
      content: "User B personal note about onboarding checklist.",
      tags: ["note"],
      importance: 0.5
    });

    const noOwner = await memory.search({
      text: "onboarding checklist",
      scopes: ["user"]
    });
    expect(noOwner).toHaveLength(0);

    const ownerAResults = await memory.search({
      text: "onboarding checklist",
      scopes: ["user"],
      ownerId: "user_a"
    });
    expect(ownerAResults.map((result) => result.record.id)).toEqual([ownerA.id]);
  });

  it("fails closed for ORG-scoped records (a missing orgId excludes; an org never leaks to another org)", async () => {
    const memory = new InMemoryMemoryStore();
    const orgA = await memory.put({
      scope: "org",
      orgId: "org_a",
      kind: "semantic",
      content: "Org A confidential: the acquisition closes next quarter.",
      tags: ["secret"],
      importance: 0.9
    });
    const orgB = await memory.put({
      scope: "org",
      orgId: "org_b",
      kind: "semantic",
      content: "Org B confidential: the acquisition closes next quarter.",
      tags: ["secret"],
      importance: 0.9
    });

    // Dropped orgId MUST fail closed (previously org-scope was fail-OPEN → return true).
    const noOrg = await memory.search({ text: "acquisition closes", scopes: ["org"] });
    expect(noOrg).toHaveLength(0);

    // Matching orgId returns only that org's record; never the other org's.
    const orgAResults = await memory.search({ text: "acquisition closes", scopes: ["org"], orgId: "org_a" });
    expect(orgAResults.map((result) => result.record.id)).toEqual([orgA.id]);
    const orgBResults = await memory.search({ text: "acquisition closes", scopes: ["org"], orgId: "org_b" });
    expect(orgBResults.map((result) => result.record.id)).toEqual([orgB.id]);
    expect(orgBResults.map((result) => result.record.id)).not.toContain(orgA.id);
  });

  it("fail-closes a raw list() read by tenant identity (Phase 2C: never surface another tenant via list)", async () => {
    const records = [
      { id: "g", scope: "global", content: "shared", tags: [], importance: 0.5, createdAt: "", updatedAt: "" },
      { id: "orgA", scope: "org", orgId: "org_a", content: "a", tags: [], importance: 0.5, createdAt: "", updatedAt: "" },
      { id: "orgB", scope: "org", orgId: "org_b", content: "b", tags: [], importance: 0.5, createdAt: "", updatedAt: "" },
      { id: "userA", scope: "user", ownerId: "user_a", content: "ua", tags: [], importance: 0.5, createdAt: "", updatedAt: "" },
      { id: "wsA", scope: "workspace", workspaceId: "ws_a", content: "wa", tags: [], importance: 0.5, createdAt: "", updatedAt: "" }
    ] as const;

    // org_a caller: sees global + org_a + (user/workspace only with matching ids) — NEVER org_b.
    const forOrgA = filterMemoryRecordsForScopeIdentity([...records], { orgId: "org_a" });
    expect(forOrgA.map((r) => r.id).sort()).toEqual(["g", "orgA"]);
    expect(forOrgA.map((r) => r.id)).not.toContain("orgB");

    // A DROPPED tenant id excludes every tenant-scoped record (only global survives) — fail-closed.
    const noIdentity = filterMemoryRecordsForScopeIdentity([...records], {});
    expect(noIdentity.map((r) => r.id)).toEqual(["g"]);

    // Full identity surfaces exactly the caller's own tenant records + global.
    const full = filterMemoryRecordsForScopeIdentity([...records], { orgId: "org_a", ownerId: "user_a", workspaceId: "ws_a" });
    expect(full.map((r) => r.id).sort()).toEqual(["g", "orgA", "userA", "wsA"]);
  });

  it("keeps GLOBAL scope intentionally shared (no tenant id required) — the one fail-open-by-design scope", async () => {
    const memory = new InMemoryMemoryStore();
    const shared = await memory.put({
      scope: "global",
      kind: "semantic",
      content: "Global convention: prefer absolute paths for deliverables.",
      tags: ["convention"],
      importance: 0.6
    });
    const results = await memory.search({ text: "absolute paths for deliverables", scopes: ["global"] });
    expect(results.map((result) => result.record.id)).toContain(shared.id);
  });

  it("records the actor (actorAgentId/actorUserId) in the record.delete op log for the retraction audit", async () => {
    const memory = new InMemoryMemoryStore();
    const record = await memory.put(
      {
        scope: "workspace",
        workspaceId: "tenant_audit",
        kind: "semantic",
        content: "Auditable record.",
        tags: ["audit"],
        importance: 0.4
      },
      { actor: { agentId: "agent_writer", userId: "user_writer" } }
    );

    const putOps = await memory.listOperations({ kind: "record.put" });
    expect(putOps[0]).toMatchObject({
      memoryId: record.id,
      actorAgentId: "agent_writer",
      actorUserId: "user_writer"
    });

    const deleted = await memory.delete(record.id, {
      actor: { agentId: "agent_retractor", userId: "user_retractor" }
    });
    expect(deleted).toBe(true);

    const deleteOps = await memory.listOperations({ kind: "record.delete" });
    expect(deleteOps).toHaveLength(1);
    expect(deleteOps[0]).toMatchObject({
      memoryId: record.id,
      actorAgentId: "agent_retractor",
      actorUserId: "user_retractor"
    });
  });

  it("threads the actor through file-backed and SQLite record.delete op logs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-memory-actor-"));
    const file = new FileMemoryStore(path.join(dir, "memory.json"));
    const fileRecord = await file.put({
      scope: "workspace",
      workspaceId: "tenant_file",
      kind: "semantic",
      content: "File-backed auditable record.",
      tags: ["audit"],
      importance: 0.4
    });
    await file.delete(fileRecord.id, { actor: { agentId: "agent_file", userId: "user_file" } });
    const fileDeleteOps = await file.listOperations({ kind: "record.delete" });
    expect(fileDeleteOps[0]).toMatchObject({
      memoryId: fileRecord.id,
      actorAgentId: "agent_file",
      actorUserId: "user_file"
    });

    const sqlite = await SqliteMemoryStore.open(path.join(dir, "memory.db"));
    const sqliteRecord = await sqlite.put({
      scope: "workspace",
      workspaceId: "tenant_sqlite",
      kind: "semantic",
      content: "SQLite auditable record.",
      tags: ["audit"],
      importance: 0.4
    });
    await sqlite.delete(sqliteRecord.id, { actor: { agentId: "agent_sqlite", userId: "user_sqlite" } });
    const sqliteDeleteOps = await sqlite.listOperations({ kind: "record.delete" });
    expect(sqliteDeleteOps[0]).toMatchObject({
      memoryId: sqliteRecord.id,
      actorAgentId: "agent_sqlite",
      actorUserId: "user_sqlite"
    });
    sqlite.close();
  });
});
