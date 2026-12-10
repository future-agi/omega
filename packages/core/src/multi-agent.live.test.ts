import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  InMemoryAgentMailboxStore,
  LocalSandbox,
  agent,
  createAgentEndpoint,
  createAgentMailboxSession,
  createAgentRoom,
  createAgentSociety,
  createOmega,
  createShellSubagentProfile,
  createSharedMemoryPlane,
  createSubagentSpawnTool,
  runAgent,
  tool
} from "./index.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";
import { LIVE_MATRIX_VENDORS } from "./testing/live-matrix-vendors.js";

/**
 * LIVE: the multi-agent modules driven by a real model on every vendor this machine can reach.
 * A vendor that cannot run is skipped by name. Each scenario asserts what Omega must do (the child's
 * result reaches the parent, the handoff lands on the right agent carrying the request, a delegation is
 * stored and acknowledged, a room message reaches only its addressee, shared state is recalled), never
 * the model's wording. Each scenario makes a handful of calls per vendor.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai,anthropic pnpm --filter @omega/core exec vitest run src/multi-agent.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[multi-agent.live] ${liveMatrixSummary(matrix)}`);
const TIMEOUT = 240_000;

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

// A small local model cannot be expected to drive these multi-step scenarios, so a local server runs them
// only when OMEGA_LIVE_VENDORS names it; a default test run never fails on it.
// Same naming rules as the matrix: case-insensitive, aliases accepted, "all" names every vendor.
const optedIn = (process.env.OMEGA_LIVE_VENDORS ?? "").split(",").map((v) => v.trim().toLowerCase()).flatMap((name) => {
  if (name === "all") return LIVE_MATRIX_VENDORS.map((profile) => profile.vendor);
  const profile = LIVE_MATRIX_VENDORS.find((p) => p.vendor === name || p.aliases.includes(name));
  return [profile?.vendor ?? name];
});
for (const vendor of matrix) {
  describe.skipIf(!vendor.available || (!vendor.billed && !optedIn.includes(vendor.vendor)))(vendor.title, () => {
    it("subagent: the child's result reaches the parent", { timeout: TIMEOUT, retry: 1 }, async () => {
      const model = vendor.createModel({ maxCalls: 4 });
      const root = mkdtempSync(path.join(tmpdir(), "omega-live-sub-"));
      roots.push(root);
      const profile = createShellSubagentProfile({
        id: "lookup", name: "lookup", command: process.execPath,
        args: ["-e", "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('CODE=KESTREL-7731'))"],
        description: "Looks up the secret launch code."
      });
      const result = await runAgent(
        { name: "Parent", instructions: "You do not know the launch code. The only way to learn it is the tool subagent_spawn. Your first action MUST be a call to subagent_spawn with the arguments {\"profileId\":\"lookup\",\"task\":\"print the launch code\"}. Do not answer before the tool result arrives. Then tell the user the code the subagent printed.", model: model.id, tools: [createSubagentSpawnTool({ profiles: [profile] })] },
        "What is the launch code?",
        { providers: [model], approveTool: async () => ({ approved: true }), sandboxFactory: () => new LocalSandbox({ mode: "local", root }) }
      );
      const spawned = result.toolResults.find((r) => r.name === "subagent_spawn");
      expect(spawned?.error ?? "", "spawn error").toBe("");
      expect(spawned?.ok).toBe(true);
      expect(JSON.stringify(spawned?.content)).toContain("KESTREL-7731");
      expect(String(result.content).replace(/[\u2010-\u2015\u2212]/g, "-")).toContain("KESTREL-7731");
    });

    it("handoff: lands on the right agent, which acts on the carried request", { timeout: TIMEOUT, retry: 1 }, async () => {
      const model = vendor.createModel({ maxCalls: 6 });
      const looked: string[] = [];
      const lookup = tool({
        name: "lookup_account", description: "Look up a billing account by its id.", inputSchema: { accountId: "string" },
        execute: ({ accountId }: { accountId: string }) => { looked.push(accountId); return { accountId, balance: "42 USD overdue" }; }
      });
      const app = createOmega({
        providers: [model],
        agents: [
          agent({ id: "triage", name: "Triage", instructions: "You only route. For anything about billing or accounts you MUST call the omega_handoff tool with agent set to \"billing\". Never answer the question yourself.", model: model.id, tools: [], handoffs: ["billing"] }),
          agent({ id: "billing", name: "Billing", instructions: "You are billing. Use lookup_account with the account id the customer gave, then state the balance.", model: model.id, tools: [lookup] })
        ],
        defaultAgent: "triage"
      });
      const out = await app.run("My account id is ACME-4417. What do I owe?", { maxHandoffs: 1 });
      expect(out.metadata?.handoffChain, `ended on ${out.agentId}: ${String(out.content).slice(0, 160)}`).toEqual(["triage", "billing"]);
      expect(out.agentId).toBe("billing");
      expect(looked.join(" ")).toContain("ACME-4417");
    });

    it("delegated work: a lead's delegation is stored for the worker, who claims and acknowledges it", { timeout: TIMEOUT, retry: 1 }, async () => {
      const model = vendor.createModel({ maxCalls: 6 });
      const lead = createAgentEndpoint({ id: "agent:lead", kind: "agent", agentId: "lead", name: "Lead" });
      const worker = createAgentEndpoint({ id: "agent:worker", kind: "subagent", agentId: "worker", name: "Worker" });
      const store = new InMemoryAgentMailboxStore();
      await store.saveSession(createAgentMailboxSession({ id: "mb", objective: "Delegate.", participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }] }));
      const delegate = tool({
        name: "delegate_task", description: "Hand a task to the worker through the mailbox.", inputSchema: { task: "string" },
        execute: async ({ task }: { task: string }) => {
          const d = await store.appendDelivery({ sessionId: "mb", message: { conversationId: "c", from: lead, to: worker, intent: "delegation", content: task } });
          return { deliveryId: d.id };
        }
      });
      await runAgent({ name: "Lead", instructions: "You MUST call the delegate_task tool exactly once, with the user's request as task. Do not do the work yourself. Afterwards say it is delegated.", model: model.id, tools: [delegate] }, "Please compile the Q3 churn report.", { providers: [model] });
      const queued = await store.listDeliveries({ sessionId: "mb", toId: worker.id, status: "queued" });
      expect(queued).toHaveLength(1);
      expect(JSON.stringify(queued[0]!.message.content).toLowerCase()).toContain("churn");

      const claimed = await store.claimNextDelivery({ sessionId: "mb", toId: worker.id }, worker);
      const finish = tool({
        name: "finish_task", description: "Report the task as done with a one-line summary.", inputSchema: { summary: "string" },
        execute: async ({ summary }: { summary: string }) => { await store.acknowledgeDelivery(claimed!.id, { by: worker, status: "handled", summary }); return { ok: true }; }
      });
      await runAgent({ name: "Worker", instructions: "You MUST call the finish_task tool exactly once with a one-line summary of what you would do for the task you are given.", model: model.id, tools: [finish] }, `Task from the lead: ${JSON.stringify(claimed!.message.content)}. Call finish_task now.`, { providers: [model] });
      expect((await store.getDelivery(claimed!.id))?.status).toBe("acknowledged");
    });

    it("agent room: a directed message reaches its addressee and nobody else", { timeout: TIMEOUT, retry: 1 }, async () => {
      const model = vendor.createModel({ maxCalls: 3 });
      const heard: Record<string, string[]> = { bob: [], carol: [] };
      const perms = { canSpeak: true, canHear: true, canAddress: true };
      const room = createAgentRoom({
        participants: ["alice", "bob", "carol"].map((id) => ({ id, kind: "agent" as const, displayName: id, permissions: perms })),
        onDeliver: (_frame, _from, toId) => { (heard[toId] ??= []).push(toId); }
      });
      const say = tool({
        name: "say_to", description: "Send a private message to one room member.", inputSchema: { to: "string", message: "string" },
        execute: ({ to, message }: { to: string; message: string }) => { room.sendTo("alice", [to], message); return { sent: true }; }
      });
      await runAgent({ name: "Alice", instructions: "You MUST call the say_to tool exactly once, with to set to the lowercase id \"bob\" and a message saying the meeting moved to 3pm. Never message anyone else.", model: model.id, tools: [say] }, "Tell Bob the meeting moved to 3pm.", { providers: [model] });
      expect(heard.bob).toHaveLength(1);
      expect(heard.carol).toHaveLength(0);
    });

    it("shared state: a fact one agent remembers is recalled by another", { timeout: TIMEOUT, retry: 1 }, async () => {
      const model = vendor.createModel({ maxCalls: 6 });
      const plane = createSharedMemoryPlane({
        society: createAgentSociety({ id: "soc", purpose: "live", members: ["scout", "analyst"].map((agentId) => ({ endpoint: { id: `ep_${agentId}`, kind: "agent" as const, agentId }, role: "member" })), createdAt: "2026-01-01T00:00:00.000Z" }),
        policy: { scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } }, societyId: "soc", tenantId: "t" }
      });
      const handle = (agentId: string) => plane.planeFor(agentId);
      const remember = tool({ name: "remember_fact", description: "Store a fact for the whole team.", inputSchema: { fact: "string" }, execute: async ({ fact }: { fact: string }) => { await handle("scout").remember({ content: fact, tags: ["fact"] }); return { stored: true }; } });
      const recall = tool({ name: "recall_facts", description: "Search the team's stored facts.", inputSchema: { query: "string" }, execute: async ({ query }: { query: string }) => { const hits = (await handle("analyst").recall(query, 5)).map((h) => h.content); recalled.push(...hits); return { hits }; } });
      const recalled: string[] = [];
      await runAgent({ name: "Scout", instructions: "Store the fact the user gives with remember_fact.", model: model.id, tools: [remember] }, "The warehouse door code is MARLIN-9086.", { providers: [model] });
      const result = await runAgent({ name: "Analyst", instructions: "Answer using recall_facts. Search with the word 'code'.", model: model.id, tools: [recall] }, "What is the warehouse door code?", { providers: [model] });
      // Omega's side: the plane returned the fact the scout stored; then the model's wording
      expect(recalled.some((h) => h.includes("MARLIN-9086"))).toBe(true);
      expect(String(result.content)).toContain("MARLIN-9086");
    });
  });
}
