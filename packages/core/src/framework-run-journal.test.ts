import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  createOmega,
  jsonObjectOutput,
  runAgent,
  tool,
  type ModelProvider,
  type ModelRequest,
  type RunOutput
} from "./index.js";

// The per-run `journal` option of app.run, runJson, session.run and runAgent({ run }) (audit L01-F1).
// A teller agent reads the caller's balance with one tool call and answers with it. Every tool body
// that runs is recorded, so a journal replay shows up as a missing body and a `replayed` result.

const BALANCES: Readonly<Record<string, number>> = { alice: 100, bob: 25 };

function teller() {
  const ran: string[] = [];
  const readBalance = tool({
    name: "read_balance",
    description: "Read the caller's balance.",
    annotations: { readOnly: true },
    execute: (_input, context) => {
      const owner = context.userId ?? "nobody";
      ran.push(owner);
      return { owner, balance: BALANCES[owner] ?? 0 };
    }
  });
  return { readBalance, ran };
}

/** Calls read_balance once, then answers with what it read (or hands off, when `handoffTo` is set). */
function tellerModel(id: string, handoffTo?: string): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(request: ModelRequest) {
      // Only this model's own calls count: a routed hop also carries the previous agent's tool turns.
      const result = request.messages.find((message) => message.role === "tool" && String(message.toolCallId ?? "").startsWith(`${id}-`));
      if (result !== undefined) {
        const read = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
        return handoffTo !== undefined ? { content: "Handing off.", handoff: { toAgentId: handoffTo, reason: "Continue." } } : { content: read };
      }
      return { content: "", toolCalls: [{ id: `${id}-c0`, name: "read_balance", arguments: {} }] };
    }
  };
}

function tellerApp(options: { readonly journal?: { readonly store: InMemoryOmegaDurableTaskJournalStore; readonly runId: string } } = {}) {
  const { readBalance, ran } = teller();
  const model = tellerModel("teller-model");
  const app = createOmega({
    providers: [model],
    tools: [readBalance],
    agents: [{ id: "teller", name: "Teller", instructions: "Read the balance.", model: model.id }],
    autoTracing: false,
    ...(options.journal !== undefined ? { journal: options.journal } : {})
  });
  return { app, ran };
}

const replayed = (output: RunOutput): boolean[] => output.toolResults.map((result) => result.metadata?.replayed === true);
const owner = (output: RunOutput): unknown => (output.toolResults[0]?.content as { owner?: unknown } | undefined)?.owner;

describe("app.run honours a per-run journal (L01-F1)", () => {
  it("each task keyed by its own runId: bob never gets alice's balance, even on an app with a journal", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { app, ran } = tellerApp({ journal: { store, runId: "app-journal" } });
    const alice = await app.run("balance please", { userId: "alice", orgId: "org-1", journal: { store, runId: "task-alice" } });
    const bob = await app.run("what is my balance", { userId: "bob", orgId: "org-2", journal: { store, runId: "task-bob" } });
    expect(owner(alice)).toBe("alice");
    expect(owner(bob)).toBe("bob");
    expect(bob.content).toBe(JSON.stringify({ owner: "bob", balance: 25 }));
    expect(ran).toEqual(["alice", "bob"]);
    expect(replayed(bob)).toEqual([false]);
    // The run's journal replaced the app's: nothing was journaled under the app's runId.
    expect(await store.list({ taskId: "app-journal" })).toEqual([]);
  });

  it("a retry under the same runId replays the call instead of running it again", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { app, ran } = tellerApp();
    // `journal` alone is read as the run's options, not as an agent id.
    const first = await app.run("balance", { journal: { store, runId: "order-1" } });
    const retry = await app.run("balance", { journal: { store, runId: "order-1" } });
    expect(first.toolResults[0]?.ok).toBe(true);
    expect(ran).toEqual(["nobody"]);
    expect(replayed(retry)).toEqual([true]);
    expect(await store.list({ taskId: "order-1", status: "succeeded" })).toHaveLength(1);
  });

  it("runJson forwards the journal", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { app, ran } = tellerApp();
    const output = jsonObjectOutput({ owner: "string", balance: "number" });
    await app.runJson("balance", { output, userId: "alice", journal: { store, runId: "json-1" } });
    const retry = await app.runJson("balance", { output, userId: "alice", journal: { store, runId: "json-1" } });
    expect(retry.value).toEqual({ owner: "alice", balance: 100 });
    expect(ran).toEqual(["alice"]);
    expect(replayed(retry.run)).toEqual([true]);
  });

  it("session.run forwards the journal", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { app, ran } = tellerApp();
    const session = app.session({ userId: "alice" });
    await session.run("balance", { journal: { store, runId: "session-task-1" } });
    const retry = await session.run("balance", { journal: { store, runId: "session-task-1" } });
    expect(ran).toEqual(["alice"]);
    expect(replayed(retry)).toEqual([true]);
  });

  it("app.session() refuses a journal: it would key every run of the session under one runId", () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { app } = tellerApp();
    // A JavaScript caller (or a widened object) can still pass it; the type does not offer it.
    const options = { userId: "alice", journal: { store, runId: "whole-session" } } as Parameters<typeof app.session>[0];
    expect(() => app.session(options)).toThrow(
      new TypeError("app.session() does not take a journal: a journal belongs to one task. Pass it to session.run(input, { journal }) instead.")
    );
  });

  it("runAgent forwards run.journal, which replaces its own journal for that run", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { readBalance, ran } = teller();
    const model = tellerModel("teller-run-agent");
    const spec = { name: "Teller", instructions: "Read the balance.", model: model.id, tools: [readBalance] };
    const options = { providers: [model], autoTracing: false, journal: { store, runId: "shared" } } as const;
    await runAgent(spec, "balance", { ...options, run: { userId: "alice", journal: { store, runId: "task-alice" } } });
    const bob = await runAgent(spec, "balance", { ...options, run: { userId: "bob", journal: { store, runId: "task-bob" } } });
    expect(owner(bob)).toBe("bob");
    expect(ran).toEqual(["alice", "bob"]);
    expect(await store.list({ taskId: "shared" })).toEqual([]);
  });

  it("a routed handoff chain journals every hop under the run's runId, and a retry replays both hops", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { readBalance, ran } = teller();
    const first = tellerModel("first-hop", "second");
    const second = tellerModel("second-hop");
    const app = createOmega({
      providers: [first, second],
      tools: [readBalance],
      agents: [
        { id: "first", name: "First", instructions: "x", model: first.id, handoffs: ["second"], tools: ["read_balance"] },
        { id: "second", name: "Second", instructions: "x", model: second.id, tools: ["read_balance"] } // F-L07-04: next to another agent, tools are named
      ],
      defaultAgent: "first",
      autoTracing: false
    });
    const options = { userId: "alice", maxHandoffs: 1, journal: { store, runId: "chain-1" } };
    const attempt = await app.run("balance", options);
    expect(attempt.metadata?.handoffChain).toEqual(["first", "second"]);
    // The second hop's identical call is the run's second occurrence, so it runs.
    expect(ran).toEqual(["alice", "alice"]);
    const retry = await app.run("balance", options);
    expect(retry.metadata?.handoffChain).toEqual(["first", "second"]);
    expect(ran).toEqual(["alice", "alice"]);
    expect(replayed(retry)).toEqual([true]);
    expect(await store.list({ taskId: "chain-1", status: "succeeded" })).toHaveLength(2);
  });
});

describe("runAgent's own journal is unchanged", () => {
  it("a distinct runId per task keeps tasks apart, and the same runId replays", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { readBalance, ran } = teller();
    const model = tellerModel("teller-own-journal");
    const spec = { name: "Teller", instructions: "Read the balance.", model: model.id, tools: [readBalance] };
    const base = { providers: [model], autoTracing: false } as const;
    await runAgent(spec, "balance", { ...base, journal: { store, runId: "task-alice" }, run: { userId: "alice" } });
    const bob = await runAgent(spec, "balance", { ...base, journal: { store, runId: "task-bob" }, run: { userId: "bob" } });
    const aliceRetry = await runAgent(spec, "balance", { ...base, journal: { store, runId: "task-alice" }, run: { userId: "alice" } });
    expect(owner(bob)).toBe("bob");
    expect(owner(aliceRetry)).toBe("alice");
    expect(replayed(aliceRetry)).toEqual([true]);
    expect(ran).toEqual(["alice", "bob"]);
  });
});
