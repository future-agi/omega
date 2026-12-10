import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaDurableTaskEpochTenancyError,
  agent,
  createOmega,
  defineTool,
  omegaDurableTaskStepIdempotencyKey,
  runAgent,
  type AgentSpec,
  type ModelProvider,
  type OmegaDurableTaskJournalRecord,
  type RunOutput,
  type ToolDefinition
} from "./index.js";

// The runtime tool journal keys and records each call by its run's identity, and refuses an entry that records
// another (L01-F1b). The tool, the model and the app are those of the L01-F1 verify's probe
// (`v-journal-app-probe.mjs`). Its case 1: an app built with createOmega({ journal }) whose app.run calls pass no
// journal of their own, so every run uses the app's one runId.

interface Body { readonly user: string | null; readonly org: string | null; readonly session: string | null }

function makeTool(bodies: Body[]): ToolDefinition {
  let clock = 0;
  return defineTool({
    name: "read_balance", description: "Read the caller's balance.", inputSchema: { type: "object", additionalProperties: true }, annotations: { readOnly: true },
    async execute(_input, ctx) {
      clock += 1;
      bodies.push({ user: ctx.userId ?? null, org: ctx.orgId ?? null, session: ctx.sessionId ?? null });
      return { owner: ctx.userId ?? ctx.sessionId ?? "?", balance: clock * 100 };
    }
  });
}

function provider(): ModelProvider {
  return {
    id: "probe-model", supports: ["text"],
    async generate(req) {
      const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
      return lastTool
        ? { content: "balance=" + (typeof lastTool.content === "string" ? lastTool.content : JSON.stringify(lastTool.content)) }
        : { content: "", toolCalls: [{ id: "c1", name: "read_balance", arguments: {} }] };
    }
  };
}

const agentDef = (tool: ToolDefinition): AgentSpec => ({ id: "teller", name: "Teller", instructions: "Read the balance.", model: "probe-model", tools: [tool.name] });

function probeApp() {
  const bodies: Body[] = [];
  const tool = makeTool(bodies);
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const trace = new InMemoryTraceSink();
  const app = createOmega({ providers: [provider()], tools: [tool], agents: [agent(agentDef(tool))], autoTracing: false, trace,
    journal: { store, runId: "app-journal" } });
  return { app, bodies, store, trace };
}

const replayed = (output: RunOutput): unknown => output.toolResults[0]?.metadata?.replayed;

/** The durable task layer's key for a step of a tenancy: `dtsk-` and 24 hex digits of a sha256 of the sorted JSON. */
function tenantKey(taskId: string, stepId: string, ids: { orgId?: string; ownerId?: string; workspaceId?: string; sessionId?: string }): string {
  const canonical = `{"epochId":"runtime","stepId":${JSON.stringify(stepId)},"taskId":${JSON.stringify(taskId)},"tenancy":` +
    `{"agentId":null,"orgId":${JSON.stringify(ids.orgId ?? null)},"ownerId":${JSON.stringify(ids.ownerId ?? null)},` +
    `"scope":null,"sessionId":${JSON.stringify(ids.sessionId ?? null)},"workspaceId":${JSON.stringify(ids.workspaceId ?? null)}}}`;
  return `dtsk-${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`;
}

/** Saves `entry` again under `idempotencyKey`, as a store would hand back another run's entry for the run's key. */
async function copyEntry(store: InMemoryOmegaDurableTaskJournalStore, entry: OmegaDurableTaskJournalRecord, idempotencyKey: string, metadata = entry.metadata) {
  await store.save({ taskId: entry.taskId, epochId: entry.epochId, stepId: entry.stepId, idempotencyKey, stepKind: entry.stepKind, status: "succeeded",
    ...(entry.input !== undefined ? { input: entry.input } : {}), result: entry.result ?? null, ...(metadata !== undefined ? { metadata } : {}) });
}

describe("the runtime tool journal keys each call by its run's identity (L01-F1b)", () => {
  it("probe case 1: two users' app.run calls on an app journal never share a replayed tool result", async () => {
    const { app, bodies } = probeApp();
    const a = await app.run("balance please", { sessionId: "s-alice", userId: "alice", orgId: "org-1" });
    const b = await app.run("what is my balance", { sessionId: "s-bob", userId: "bob", orgId: "org-2" });
    expect(a.content).toBe('balance={"owner":"alice","balance":100}');
    expect(b.content).toBe('balance={"owner":"bob","balance":200}');
    expect(bodies).toEqual([{ user: "alice", org: "org-1", session: "s-alice" }, { user: "bob", org: "org-2", session: "s-bob" }]);
    expect(replayed(b)).toBeUndefined();
  });

  it("a retry with the same identity replays, and runs that name only a session are keyed by it", async () => {
    const { app, bodies } = probeApp();
    const first = await app.run("balance please", { sessionId: "s-alice", userId: "alice", orgId: "org-1" });
    const retry = await app.run("balance please", { sessionId: "s-alice", userId: "alice", orgId: "org-1" });
    expect(retry.content).toBe(first.content);
    expect(replayed(retry)).toBe(true);
    const visitor = await app.run("balance", { sessionId: "visitor-1" });
    const otherVisitor = await app.run("balance", { sessionId: "visitor-2" });
    const visitorRetry = await app.run("balance", { sessionId: "visitor-1" });
    expect([replayed(visitor), replayed(otherVisitor), replayed(visitorRetry)]).toEqual([undefined, undefined, true]);
    expect(otherVisitor.content).toBe('balance={"owner":"visitor-2","balance":300}');
    expect(bodies.map((body) => body.session)).toEqual(["s-alice", "visitor-1", "visitor-2"]);
  });

  it("probe case 4: runAgent with one runId reused for two users runs bob's own call", async () => {
    const bodies: Body[] = [];
    const tool = makeTool(bodies);
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const options = (userId: string) => ({ providers: [provider()], tools: [tool], autoTracing: false, trace: new InMemoryTraceSink(), journal: { store, runId: "same" }, run: { userId } });
    const a = await runAgent(agentDef(tool), "balance", options("alice"));
    const b = await runAgent(agentDef(tool), "different question", options("bob"));
    expect(a.content).toBe('balance={"owner":"alice","balance":100}');
    expect(b.content).toBe('balance={"owner":"bob","balance":200}');
  });

  it("each entry records the run's identity, and its key covers it as the durable task layer keys a step's tenancy", async () => {
    const { app, store } = probeApp();
    await app.run("balance", { sessionId: "s-alice", userId: "alice", orgId: "org-1", workspaceId: "w-1" });
    await app.run("balance");
    // Picked by content: store.list orders entries made in one millisecond by their key, not by when they were made.
    const entries = await store.list({ taskId: "app-journal" });
    expect(entries).toHaveLength(2);
    const named = entries.find((entry) => entry.metadata?.tenancy !== undefined);
    const none = entries.find((entry) => entry.metadata?.tenancy === undefined);
    expect(named?.metadata?.tenancy).toEqual({ orgId: "org-1", ownerId: "alice", workspaceId: "w-1", sessionId: "s-alice" });
    expect(named?.idempotencyKey).toBe(tenantKey("app-journal", named!.stepId, { orgId: "org-1", ownerId: "alice", workspaceId: "w-1", sessionId: "s-alice" }));
    // A run that names no identity records none, and is keyed by that empty identity: never by the key earlier versions computed.
    expect(none?.metadata).not.toHaveProperty("tenancy");
    expect(none?.idempotencyKey).toBe(tenantKey("app-journal", none!.stepId, {}));
    expect(none?.idempotencyKey).not.toBe(omegaDurableTaskStepIdempotencyKey({ taskId: "app-journal", epochId: "runtime", stepId: none!.stepId }));
  });

  it("no run replays an entry journaled before this release: an anonymous run runs its own call, not alice's (L01-F1b verify H2)", async () => {
    const { app, bodies, store } = probeApp();
    await app.run("balance please", { sessionId: "s-alice", userId: "alice", orgId: "org-1" });
    // Alice's entry as an earlier version journaled it: under the key without ids, recording no identity.
    const [alice] = await store.list({ taskId: "app-journal" });
    const legacyMetadata = Object.fromEntries(Object.entries(alice!.metadata ?? {}).filter(([field]) => field !== "tenancy"));
    await copyEntry(store, alice!, omegaDurableTaskStepIdempotencyKey({ taskId: "app-journal", epochId: "runtime", stepId: alice!.stepId }), legacyMetadata);
    const anonymous = await app.run("balance");
    expect(replayed(anonymous)).toBeUndefined();
    expect(anonymous.content).not.toContain("alice");
    expect(bodies.map((body) => body.user)).toEqual(["alice", null]);
  });

  it("a runJson retry with no sessionId replays its repair turn's calls: every run of the call is keyed by the caller's ids (L01-F1b verify H1)", async () => {
    const charges: string[] = [];
    const chargeCard = defineTool({
      name: "charge_card", description: "Charge the caller's card.", inputSchema: { type: "object", additionalProperties: true },
      async execute(_input, ctx) {
        charges.push(ctx.userId ?? "?");
        return { charged: charges.length };
      }
    });
    // The first run charges and answers in prose; its repair turn charges again and answers in JSON.
    const payer: ModelProvider = {
      id: "payer-model", supports: ["text"],
      async generate(req) {
        const toolMessages = req.messages.filter((m) => m.role === "tool").length;
        if (req.messages[req.messages.length - 1]?.role !== "tool") return { content: "", toolCalls: [{ id: `c${toolMessages}`, name: "charge_card", arguments: {} }] };
        return { content: toolMessages === 1 ? "Charged." : '{"charged":true}' };
      }
    };
    const app = createOmega({ providers: [payer], tools: [chargeCard], autoTracing: false, trace: new InMemoryTraceSink(),
      agents: [agent({ id: "payer", name: "Payer", instructions: "Pay.", model: "payer-model", tools: ["charge_card"] })] });
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const pay = () => app.runJson("pay", { userId: "ada", journal: { store, runId: "order-1" }, output: { type: "object" }, maxRepairs: 1 });
    const first = await pay();
    const retry = await pay();
    expect([first.repairs, retry.repairs]).toEqual([1, 1]);
    expect(charges).toEqual(["ada", "ada"]);
    expect(retry.run.toolResults.map((result) => result.metadata?.replayed)).toEqual([true]);
    // Both calls are journaled under ada's ids alone: the session id the runtime generated for the first run does not count.
    expect((await store.list({ taskId: "order-1" })).map((entry) => entry.metadata?.tenancy)).toEqual([{ ownerId: "ada" }, { ownerId: "ada" }]);
  });

  it("an entry that records another identity under the run's key is refused with the typed error, never replayed", async () => {
    const { app, bodies, store, trace } = probeApp();
    await app.run("balance please", { sessionId: "s-alice", userId: "alice", orgId: "org-1" });
    const [alice] = await store.list({ taskId: "app-journal" });
    const bobKey = tenantKey("app-journal", alice!.stepId, { orgId: "org-2", ownerId: "bob", sessionId: "s-bob" });
    await copyEntry(store, alice!, bobKey);
    const refused = await app.run("what is my balance", { sessionId: "s-bob", userId: "bob", orgId: "org-2" }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
    const error = refused as OmegaDurableTaskEpochTenancyError;
    expect([error.name, error.code, error.operation, error.reason, error.taskId, error.epochId]).toEqual(
      ["OmegaDurableTaskEpochTenancyError", "DURABLE_TASK_EPOCH_TENANCY", "tool_replay", "mixed", "app-journal", "runtime"]);
    expect(error.tenancies).toEqual([{ orgId: "org-2", ownerId: "bob", sessionId: "s-bob", idempotencyKeys: [bobKey] }]);
    // The error reaches bob's caller: it names neither alice's balance nor her ids.
    expect(error.message).not.toMatch(/alice|org-1|balance/);
    expect(bodies.map((body) => body.user)).toEqual(["alice"]);
    expect((await trace.list()).filter((event) => event.kind === "tool.replayed")).toHaveLength(0);
    expect((await trace.list()).find((event) => event.kind === "tool.finished" && event.data.journalTenancyRefused !== undefined)?.data).toMatchObject({
      ok: false, journalReplayBlocked: true, journalTenancyRefused: "mixed", idempotencyKey: bobKey });
  });

  it("an entry with no recorded identity under a named run's key is refused, and one whose identity cannot be read", async () => {
    const { app, store } = probeApp();
    await app.run("balance");
    const [none] = await store.list({ taskId: "app-journal" });
    await copyEntry(store, none!, tenantKey("app-journal", none!.stepId, { orgId: "org-2", ownerId: "bob" }));
    await expect(app.run("balance", { userId: "bob", orgId: "org-2" })).rejects.toMatchObject({ code: "DURABLE_TASK_EPOCH_TENANCY", reason: "mixed" });
    const cyKey = tenantKey("app-journal", none!.stepId, { ownerId: "cy" });
    await copyEntry(store, none!, cyKey, { tenancy: "cy" });
    await expect(app.run("balance", { userId: "cy" })).rejects.toMatchObject({
      code: "DURABLE_TASK_EPOCH_TENANCY", reason: "undetermined", tenancies: [],
      undetermined: [{ stepId: none!.stepId, idempotencyKey: cyKey, reason: "its metadata.tenancy is not an object" }]
    });
  });
});
