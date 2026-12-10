/**
 * P-POLL phase A red cases: @omega/core's memory paths (work/p-poll/INVENTORY.md): the dispatch-receipt and
 * delegated-work record builders, the memory tools, LayeredMemory's fences and EmbodiedLayeredMemory.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution its
 * inventory entry names, and expects the clean outcome again. At 9517344c1 the polluted half fails. Phase B removed the
 * P_POLL_RED skip as each entry was fixed; since the P-POLL B2 verify repair (PP-43's end-to-end case, with PP-48) every
 * case here runs in the normal suite. The harness is scripts/lib/pollution-harness.mjs.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { afterEach, describe, expect, it } from "vitest";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync } from "../../../../scripts/lib/pollution-harness.mjs";
import {
  omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput,
  omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput
} from "../delegated-work.js";
import { EmbodiedLayeredMemory } from "../embodied-layered-memory.js";
import { agent, runAgent } from "../framework.js";
import { createLayeredMemory, type AgentMemoryContext, type LayeredMemoryPolicy } from "../memory-layers.js";
import { memoryTools } from "../memory-tools.js";
import { SqliteMemoryStore } from "../sqlite.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "../types.js";
import {
  createWorkflowDispatchPolicyPromotionReceipt,
  workflowDispatchPolicyPromotionReceiptToMemoryRecordInput,
  workflowDispatchPolicyPromotionReceiptToMemorySeed
} from "../workflow-dispatch-policy-receipts.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function sqliteStore(): Promise<{ store: SqliteMemoryStore; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-red-sqlite-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.db");
  return { store: await SqliteMemoryStore.open(file), file };
}
const CONTROL = "control, clean prototype";
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);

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

// PP-44 and PP-41 are fixed (P-POLL B2.2): their cases run in the normal suite.
describe("P-POLL fixed: core SQLite recall SQL and LayeredMemory fences read only own ids (PP-44, PP-41, B2.2)", () => {
  // PP-44: core's SqliteMemoryStore built its recall SQL from query ids read through Object.prototype (red at 9517344c1 and
  // b55b3411c).
  it("PP-44 core SQLite recall: a query that names no workspace never selects a workspace's rows", async () => {
    const { store } = await sqliteStore();
    await store.put({ scope: "workspace", workspaceId: "w-acme", content: "acme secret: the vault code is 4471", tags: [], importance: 0.5 });
    const query = { text: "vault code", scopes: ["workspace" as const] };
    expect((await store.search(query)).length, CONTROL).toBe(0);
    const hits = await withPollution({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } }, () => store.search(query));
    expect(hits.map((hit) => hit.record.content)).toEqual([]);
    // PP-10's fix alone would make the hits empty while the SQL still selects acme's rows: the SQL builder itself must
    // read no inherited id.
    const traced = await traceInheritedReads(["workspaceId"], () => store.search(query), { values: { workspaceId: "w-acme" } });
    expect(readsAt(traced.reads, "core/src/sqlite.ts", "memorySearchSql").map((read) => read.field)).toEqual([]);
  });

  // PP-41: LayeredMemory's society and shared fences compared ids read through Object.prototype (red at 9517344c1 and
  // b55b3411c).
  it("PP-41 LayeredMemory: a context with no tenant or society never reads tenant-1's shared or society scope", async () => {
    const policy: LayeredMemoryPolicy = {
      scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } },
      societyId: "team-alpha", tenantId: "tenant-1"
    };
    let tick = 1_000_000;
    const mem = createLayeredMemory(policy, { backend: { now: () => (tick += 1000) } });
    const owner: AgentMemoryContext = { agentId: "agent-a", societyId: "team-alpha", tenantId: "tenant-1" };
    await mem.write({ content: "society: the vault code is 4471", tags: ["vault"], importance: 0.9 }, owner, "society");
    await mem.write({ content: "shared: the vault code is 4471", tags: ["vault"], importance: 0.9 }, owner, "shared");
    const outsider: AgentMemoryContext = { agentId: "intruder" };
    const scopes = async () => (await mem.retrieve("vault code", outsider, 10)).map((hit) => hit.sourceScope).filter((scope) => scope !== "private");
    expect(await scopes(), CONTROL).toEqual([]);
    expect(await withPollution({ mode: "value", fields: ["tenantId", "societyId"], values: { tenantId: "tenant-1", societyId: "team-alpha" } }, scopes)).toEqual([]);
  });
});

// PP-38, PP-39 and PP-40 are fixed (P-POLL B2.3): their cases run in the normal suite. PP-43's end-to-end case stays in
// the skip below: it also needs the runtime's own copy of the run input (PP-48).
describe("P-POLL fixed: the record builders and the memory tools read only own options and ids (PP-38, PP-39, PP-40, B2.3)", () => {
  // PP-38: the dispatch-receipt builders read their options (scope, ids) through Object.prototype (red at 9517344c1 and
  // 89c484238).
  it("PP-38a dispatch receipt record: options without an owner never yield an inherited ownerId", () => {
    const r = receipt();
    expect(own(workflowDispatchPolicyPromotionReceiptToMemoryRecordInput(r, {}), "ownerId"), CONTROL).toBeUndefined();
    const input = withPollutionSync({ mode: "value", fields: ["ownerId", "workspaceId"], values: { ownerId: "user-ana-1", workspaceId: "w-acme" } },
      () => workflowDispatchPolicyPromotionReceiptToMemoryRecordInput(r, {}));
    expect({ ownerId: own(input, "ownerId"), workspaceId: own(input, "workspaceId") }).toEqual({ ownerId: undefined, workspaceId: undefined });
  });

  it("PP-38b dispatch receipt seed: options without a scope keep the agent default", () => {
    const r = receipt();
    expect(workflowDispatchPolicyPromotionReceiptToMemorySeed(r, {}).scope, CONTROL).toBe("agent");
    expect(withPollutionSync({ mode: "value", fields: ["scope"], values: { scope: "org" } }, () => workflowDispatchPolicyPromotionReceiptToMemorySeed(r, {}).scope)).toBe("agent");
  });

  // PP-39: the delegated-work record builders read options and profile.sessionId through Object.prototype (red at
  // 9517344c1 and 89c484238).
  it("PP-39a team optimization record: options without an owner never yield an inherited ownerId", () => {
    const build = () => omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(teamProfile as never, {});
    expect(own(build(), "ownerId"), CONTROL).toBeUndefined();
    const input = withPollutionSync({ mode: "value", fields: ["ownerId", "sessionId"], values: { ownerId: "user-ana-1", sessionId: "s-acme" } }, build);
    expect({ ownerId: own(input, "ownerId"), sessionId: own(input, "sessionId") }).toEqual({ ownerId: undefined, sessionId: undefined });
  });

  it("PP-39b responder policy record: the builder reads no option through Object.prototype", async () => {
    // Trace-only: the polluted half asserts no inherited read; the clean build of the same record is the control. The
    // profile is a responder-policy profile (P-POLL B2.3: phase A2's fixture had no `policies`, so the control threw a
    // TypeError and the traced half never ran).
    const responder = { ...teamProfile, status: "ready", sessions: 1, policies: [], averageResponseCoverageRate: 0, averageResponderPolicyCoverageRate: 0, averageResponderPolicyEvidenceCoverageRate: 0 };
    const build = () => omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput(responder as never, {});
    expect(own(build(), "ownerId"), CONTROL).toBeUndefined();
    const traced = await traceInheritedReads(["ownerId", "workspaceId", "agentId", "sessionId", "scope"], build,
      { values: { ownerId: "user-ana-1" } });
    expect(readsAt(traced.reads, "core/src/delegated-work.ts").map((read) => read.field)).toEqual([]);
  });

  // PP-40: the memory tools took the run's user / workspace / org from a context read through Object.prototype (red at
  // 9517344c1 and 89c484238).
  it("PP-40 memory tools: a run without a signed-in user never searches ada's facts", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: ["memory_tools"], importance: 0.8 });
    const [, search] = memoryTools({ store });
    const run = () => (search as unknown as { execute(input: unknown, context: unknown): Promise<Record<string, unknown>> })
      .execute({ query: "aisle seats" }, { sessionId: "monday" });
    expect((await run()).ok, CONTROL).toBe(false);
    const result = await withPollution({ mode: "value", fields: ["userId"], values: { userId: "ada" } }, run);
    expect(result.ok).toBe(false);
  });
});

// PP-45, PP-46, PP-47 and PP-42 are fixed (P-POLL B2.4): their cases run in the normal suite.
describe("P-POLL fixed: core SQLite columns, operation log and export filters, and the embodied policy read only own fields (PP-45, PP-46, PP-47, PP-42, B2.4)", () => {
  // PP-45: core's SqliteMemoryStore writes its tenancy index columns from fields read through Object.prototype; the
  // verbatim record_json has only own fields, so the row's columns and its record disagree after the pollution ends.
  it("PP-45 core SQLite columns: a record written without an org is never indexed under an inherited org_id", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const columns = (file: string): unknown[] => {
      const db = new DatabaseSync(file);
      try { return (db.prepare("SELECT org_id FROM omega_memory ORDER BY rowid").all() as { org_id: unknown }[]).map((row) => row.org_id); } finally { db.close(); }
    };
    const clean = await sqliteStore();
    await clean.store.put({ scope: "agent", agentId: "a1", content: "control note", tags: [], importance: 0.5 });
    expect(columns(clean.file), CONTROL).toEqual([null]);
    const polluted = await sqliteStore();
    await withPollution({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } },
      () => polluted.store.put({ scope: "agent", agentId: "a1", content: "note written while polluted", tags: [], importance: 0.5 }));
    expect(columns(polluted.file)).toEqual([null]);
  });

  // PP-46: core's SqliteMemoryStore operation log copies actor and tenancy read through Object.prototype.
  it("PP-46 core SQLite operation log: a put names neither an inherited actor nor an inherited owner", async () => {
    const entry = async (pollute: boolean) => {
      const { store } = await sqliteStore();
      const write = () => store.put({ scope: "agent", agentId: "a1", content: "note", tags: [], importance: 0.5 });
      if (pollute) await withPollution({ mode: "value", fields: ["ownerId", "actor"], values: { ownerId: "user-ana-1", actor: { agentId: "attacker" } } }, write);
      else await write();
      const [operation] = await store.listOperations();
      const after = (operation?.after ?? {}) as Record<string, unknown>;
      return { ownerId: Object.hasOwn(after, "ownerId") ? after.ownerId : undefined, actor: operation?.actorAgentId };
    };
    expect(await entry(false), CONTROL).toEqual({ ownerId: undefined, actor: undefined });
    expect(await entry(true)).toEqual({ ownerId: undefined, actor: undefined });
  });

  // PP-47: core's SqliteMemoryStore snapshot / export / projection filters read options through Object.prototype.
  it("PP-47 core SQLite export: an export without a scope option keeps every scope", async () => {
    const { store } = await sqliteStore();
    await store.put({ scope: "agent", agentId: "a1", content: "agent note", tags: [], importance: 0.5 });
    await store.put({ scope: "workspace", workspaceId: "w1", content: "workspace note", tags: [], importance: 0.5 });
    expect((await store.exportSnapshot({ label: "all" })).records.length, CONTROL).toBe(2);
    const bundle = await withPollution({ mode: "value", fields: ["scope"], values: { scope: "agent" } }, () => store.exportSnapshot({ label: "all" }));
    expect(bundle.records.length).toBe(2);
  });

  // PP-42: EmbodiedLayeredMemory builds its per-agent policy from ctx.tenantId read through Object.prototype.
  it("PP-42 EmbodiedLayeredMemory: remembering for a context without a tenant reads no inherited tenantId", async () => {
    const mem = new EmbodiedLayeredMemory({});
    const traced = await traceInheritedReads(["tenantId"], () => mem.remember({ content: "deploy failed: migration timeout", tags: ["deploy"] }, { agentId: "agent-z" }),
      { values: { tenantId: "tenant-1" } });
    expect(traced.error, CONTROL).toBeUndefined();
    expect(readsAt(traced.reads, "core/src/embodied-layered-memory.ts").map((read) => read.field)).toEqual([]);
  });
});

describe("P-POLL fixed: a run that names no user runs as no user, end to end (PP-43 with PP-48, B2 verify repair)", () => {
  // PP-43: the runtime copies the run's userId / orgId / workspaceId / sessionId (and agentId) through Object.prototype
  // into the run context every tool and the runtime memory see (found by the pollution sweep's read trace).
  it("PP-43 run context: a run with no user id never runs as an inherited user (memory_search end to end)", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: ["memory_tools"], importance: 0.8 });
    const tools = memoryTools({ store });
    const search = async (): Promise<string> => {
      const results: string[] = [];
      const model = {
        id: "scripted", supports: ["text"],
        async generate(request: ModelRequest): Promise<ModelResponse> {
          const tool = [...request.messages].reverse().find((message) => message.role === "tool");
          if (tool === undefined) return { content: "", toolCalls: [{ id: "call_search", name: "memory_search", arguments: { query: "aisle seats" } }] };
          results.push(typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content));
          return { content: "done" };
        }
      } as unknown as ModelProvider;
      await runAgent(agent({ name: "Concierge", instructions: "Look it up.", model: "scripted", tools }), "Which seats do I prefer?",
        { providers: [model], memory: store, run: { sessionId: "monday" } });
      return results[0] ?? "";
    };
    expect(await search(), CONTROL).toContain('"ok":false');
    expect(await withPollution({ mode: "value", fields: ["userId"], values: { userId: "ada" } }, search)).toContain('"ok":false');
  });

});
