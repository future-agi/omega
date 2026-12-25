import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  OMEGA_HANDOFF_TOOL_NAME,
  createOmega, createSocietyCriterionReceipt, createSocietyReceiptCarryLedger, societyAnswerQualification,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RuntimePendingToolTurn, type RuntimeTurnCommittedHandler, type SocietyReceiptCarry,
  type ToolCall
} from "./index.js";

/**
 * Safe-depth #27: a host resumes a run suspended inside a
 * handed-off specialist with app.run(specialist, input, { pendingToolTurn, handoffResume: { chain }, maxHandoffs:
 * <original> }) from its own durable record. The app checks the chain before anything runs, dispatches the
 * specialist's restored turn first, never reruns or re-hands-off the earlier agents, consumes the restored turn once,
 * counts the hops already taken, re-checks every later hop, and tells each agent the same provenance an uninterrupted
 * run would. A caller's own metadata.handoffFrom is still dropped.
 */
interface Seen { readonly agent: string; readonly handoffFrom: unknown; readonly system: string; readonly tools: readonly string[] }
const handoff = (from: string, to: string): ModelResponse => ({
  content: `${from} passing`,
  toolCalls: [{ id: `h-${from}-${to}`, name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: to, reason: "next" } }]
});
const effect: ToolCall = { id: "effect-call", name: "effect", arguments: {} };
const gate: ToolCall = { id: "gate-call", name: "gate", arguments: {} };

function fixture(bAfterResume: ModelResponse = handoff("B", "C")) {
  const script: Record<string, ModelResponse[]> = {
    A: [handoff("A", "B")],
    B: [{ content: "", toolCalls: [effect, gate] }, bAfterResume, { content: "B final" }],
    C: [{ content: "C final" }]
  };
  const seen: Seen[] = [];
  const counts = { effects: 0, gates: 0 };
  let suspend = true;
  const provider: ModelProvider = {
    id: "continuation-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const id = request.agent.id;
      const system = request.messages.find((m) => m.role === "system");
      seen.push({
        agent: id,
        handoffFrom: request.metadata?.handoffFrom,
        system: typeof system?.content === "string" ? system.content : JSON.stringify(system?.content ?? ""),
        tools: request.tools.map((tool) => tool.name)
      });
      const next = script[id]?.shift();
      if (next === undefined) throw new Error(`unexpected dispatch for ${id}`);
      return next;
    }
  };
  const app = createOmega({
    providers: [provider],
    autoTracing: false,
    streaming: "off",
    journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "handoff-continuation-run" },
    tools: [
      { name: "effect", description: "Count a mutating effect.", inputSchema: { type: "object", properties: {} }, execute: () => ({ count: ++counts.effects }) },
      { name: "gate", description: "An approval-gated effect.", inputSchema: { type: "object", properties: {} },
        annotations: { approval: { mode: "always" } }, execute: () => ({ count: ++counts.gates }) }
    ],
    approveTool: () => {
      if (suspend) throw new Error("Approval suspended.");
      return { approved: true };
    },
    agents: [
      { id: "A", name: "A", instructions: "You are A.", model: provider.id, handoffs: ["B"], tools: [] },
      { id: "B", name: "B", instructions: "You are B.", model: provider.id, handoffs: ["C"], tools: ["effect", "gate"], sandbox: { mode: "none" } },
      { id: "C", name: "C", instructions: "You are C.", model: provider.id, tools: [] }
    ],
    defaultAgent: "A"
  });
  return { app, seen, counts, approve: () => { suspend = false; } };
}

/** Run A -> B until B's gated call suspends; return the checkpoint a host persists (a JSON round trip). */
async function suspendedInB(bAfterResume?: ModelResponse) {
  const f = fixture(bAfterResume);
  let saved: RuntimePendingToolTurn | undefined;
  await expect(f.app.run("A", { input: "Do the task.", sessionId: "continuation" }, {
    maxHandoffs: 3,
    onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
  })).rejects.toThrow("Approval suspended.");
  expect(saved !== undefined, "the host received a pending tool turn").toBe(true);
  expect(f.seen.map((s) => s.agent).join(",") === "A,B", "A handed off to B before the suspension").toBe(true);
  expect(f.counts.effects === 1 && f.counts.gates === 0, "B's ungated effect ran once; the gated call is pending").toBe(true);
  f.seen.length = 0;
  f.approve();
  return { ...f, saved: saved! };
}

const resume = { handoffResume: { chain: ["A"] } } as const;

describe("resuming inside a handed-off specialist through app.run (safe-depth #27)", () => {
  it("dispatches B's restored turn first, never reruns A, consumes the turn once, and keeps A in every later provenance", async () => {
    const f = await suspendedInB();
    const out = await f.app.run("B", { input: "Do the task.", sessionId: "continuation" }, { ...resume, pendingToolTurn: f.saved, maxHandoffs: 3 });
    expect(f.seen.map((s) => s.agent).join(",") === "B,C", "after resume only B then C are dispatched; A is never rerun").toBe(true);
    expect(f.counts.gates === 1, "the approved gated call ran exactly once").toBe(true);
    expect(f.counts.effects === 1, "the already-journaled effect is replayed, not repeated").toBe(true);
    expect(JSON.stringify(f.seen[0]?.handoffFrom) === JSON.stringify(["A"]), "B is told the conversation came from A").toBe(true);
    expect(JSON.stringify(f.seen[1]?.handoffFrom) === JSON.stringify(["A", "B"]), "C is told the conversation went through A then B").toBe(true);
    expect(JSON.stringify(out.metadata?.handoffChain) === JSON.stringify(["A", "B", "C"]), "the whole chain is reported").toBe(true);
    expect(out.content === "C final", "C answered").toBe(true);
    expect(!out.toolResults.some((r) => r.name === "gate" || r.name === "effect"), "the restored turn is not passed to C").toBe(true);
    // Authority: each agent runs with its own registered instructions and tools, never an earlier agent's.
    const b = f.seen[0]!;
    const c = f.seen[1]!;
    expect(b.system.includes("You are B.") && !b.system.includes("You are A.") && !b.system.includes("You are C."), "B keeps B's registered instructions").toBe(true);
    expect(b.tools.every((name) => name === "effect" || name === "gate" || name === OMEGA_HANDOFF_TOOL_NAME || name === "ask_agent" || name === "ask_agent_result"), "B is offered only B's registered tools, the handoff tool and the ask tools").toBe(true);
    expect(c.system.includes("You are C.") && !c.system.includes("You are B.") && !c.system.includes("You are A."), "C runs with C's registered instructions").toBe(true);
    expect(!c.tools.includes("effect") && !c.tools.includes("gate"), "C is offered none of B's tools").toBe(true);
  });

  it("control: an uninterrupted run tells B and C the same provenance", async () => {
    const f = fixture();
    f.approve();
    const out = await f.app.run("A", { input: "Do the task.", sessionId: "continuation" }, { maxHandoffs: 3 });
    expect(f.seen.map((s) => s.agent).join(",") === "A,B,B,C", "A, B (tool turn), B (handoff), C").toBe(true);
    expect(JSON.stringify(f.seen[1]?.handoffFrom) === JSON.stringify(["A"]), "B is told the conversation came from A").toBe(true);
    expect(JSON.stringify(f.seen[3]?.handoffFrom) === JSON.stringify(["A", "B"]), "C is told the conversation went through A then B").toBe(true);
    expect(JSON.stringify(out.metadata?.handoffChain) === JSON.stringify(["A", "B", "C"]), "the same chain is reported").toBe(true);
  });

  it("the hops already taken count against the original maxHandoffs: with none left, B's handoff is surfaced, not routed", async () => {
    const f = await suspendedInB();
    const out = await f.app.run("B", { input: "Do the task.", sessionId: "continuation" }, { ...resume, pendingToolTurn: f.saved, maxHandoffs: 1 });
    expect(f.seen.map((s) => s.agent).join(",") === "B", "only B is dispatched").toBe(true);
    expect(out.handoff?.toAgentId === "C", "the handoff to C is surfaced, not routed").toBe(true);
    expect(f.counts.gates === 1 && f.counts.effects === 1, "the restored turn still completes once").toBe(true);
  });

  it("a later hop is still checked: a target outside the resumed agent's allowlist is not routed", async () => {
    const f = await suspendedInB(handoff("B", "A"));
    const out = await f.app.run("B", { input: "Do the task.", sessionId: "continuation" }, { ...resume, pendingToolTurn: f.saved, maxHandoffs: 3 });
    expect(f.seen.every((s) => s.agent === "B"), "only B is dispatched: A is not re-entered and nothing else is routed").toBe(true);
    expect(JSON.stringify(out.metadata?.handoffChain) === JSON.stringify(["A", "B"]), "no new hop is added to the chain").toBe(true);
  });

  it.each([
    ["an unregistered agent", { chain: ["Z"] }, "B"],
    ["a step its source does not allow", { chain: ["C"] }, "B"],
    ["a last agent that does not allow the resumed one", { chain: ["A"] }, "C"],
    ["an empty chain", { chain: [] }, "B"],
    ["a chain that is not a list", { chain: "A" }, "B"]
  ])("a resume chain with %s is refused before anything runs", async (_label, handoffResume, resumed) => {
    const f = await suspendedInB();
    await expect(f.app.run(resumed, { input: "Do the task.", sessionId: "continuation" }, { handoffResume: handoffResume as never, pendingToolTurn: f.saved, maxHandoffs: 3 }))
      .rejects.toThrow(/handoffResume: .*nothing was run/);
    expect(f.seen.length === 0 && f.counts.gates === 0 && f.counts.effects === 1, "nothing was dispatched or executed").toBe(true);
  });

  it("control: a caller's own metadata.handoffFrom is still dropped", async () => {
    const f = await suspendedInB();
    await f.app.run("B", { input: "Do the task.", sessionId: "continuation", metadata: { handoffFrom: ["A"] } }, { pendingToolTurn: f.saved, maxHandoffs: 2 });
    expect(f.seen[0]?.handoffFrom === undefined, "B is told nothing the caller wrote").toBe(true);
    expect(JSON.stringify(f.seen[1]?.handoffFrom) === JSON.stringify(["B"]), "C is told only the run's own chain").toBe(true);
  });

  it("runJson still refuses a restored turn", async () => {
    const f = await suspendedInB();
    await expect(f.app.runJson("Do the task.", { sessionId: "continuation", pendingToolTurn: f.saved } as never)).rejects.toThrow(/runJson cannot restore/);
    expect(f.seen.length === 0 && f.counts.gates === 0, "nothing was dispatched or executed").toBe(true);
  });
});

// handoffResume alone is read as a run option (lens HANDOFF-TESTS-01): app.run(input, { handoffResume }), session.run and
// runJson resume the default agent, and none of them mistakes it for an agent id.
function overloadApp() {
  const seen: Seen[] = [];
  const provider: ModelProvider = {
    id: "overload-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const system = request.messages.find((m) => m.role === "system");
      seen.push({ agent: request.agent.id, handoffFrom: request.metadata?.handoffFrom, system: typeof system?.content === "string" ? system.content : "", tools: request.tools.map((tool) => tool.name) });
      return { content: "{\"ok\":true}" };
    }
  };
  const app = createOmega({
    providers: [provider],
    autoTracing: false,
    streaming: "off",
    agents: [
      { id: "A", name: "A", instructions: "You are A.", model: provider.id, handoffs: ["B"], tools: [] },
      { id: "B", name: "B", instructions: "You are B.", model: provider.id, tools: [] }
    ],
    defaultAgent: "B"
  });
  return { app, seen };
}

describe("handoffResume as the only run option (safe-depth #27)", () => {
  it("app.run(input, { handoffResume }) resumes the default agent with the stamped provenance", async () => {
    const { app, seen } = overloadApp();
    const out = await app.run("Continue the task.", { handoffResume: { chain: ["A"] } });
    expect(seen.length === 1 && seen[0]!.agent === "B", "the default agent B runs; the input is not read as an agent id").toBe(true);
    expect(JSON.stringify(seen[0]!.handoffFrom) === JSON.stringify(["A"]), "B is told the conversation came from A").toBe(true);
    expect(JSON.stringify(out.metadata?.handoffChain) === JSON.stringify(["A", "B"]), "the whole chain is reported").toBe(true);
  });

  it("session.run(input, { handoffResume }) does the same", async () => {
    const { app, seen } = overloadApp();
    await app.session({ userId: "resume-user" }).run("Continue the task.", { handoffResume: { chain: ["A"] } });
    expect(seen.length === 1 && seen[0]!.agent === "B" && JSON.stringify(seen[0]!.handoffFrom) === JSON.stringify(["A"]), "the session's run resumes B with A's provenance").toBe(true);
  });

  it("an invalid chain given as the only option is refused before anything runs", async () => {
    const { app, seen } = overloadApp();
    await expect(app.run("Continue the task.", { handoffResume: { chain: ["Z"] } })).rejects.toThrow(/handoffResume: .*nothing was run/);
    expect(seen.length === 0, "nothing was dispatched").toBe(true);
  });

  it("runJson reads it as an option and resumes the default agent with the stamped provenance", async () => {
    const { app, seen } = overloadApp();
    const result = await app.runJson("Continue the task.", { handoffResume: { chain: ["A"] } });
    expect(seen.length === 1 && seen[0]!.agent === "B", "runJson runs the default agent; the input is not read as an agent id").toBe(true);
    expect(JSON.stringify(seen[0]!.handoffFrom) === JSON.stringify(["A"]), "B is told the conversation came from A").toBe(true);
    expect(JSON.stringify(result.run.metadata?.handoffChain) === JSON.stringify(["A", "B"]), "the whole chain is reported").toBe(true);
    expect(JSON.stringify(result.value) === JSON.stringify({ ok: true }), "runJson returned its parsed value").toBe(true);
  });

  it("runJson refuses an invalid chain before anything runs", async () => {
    const { app, seen } = overloadApp();
    await expect(app.runJson("Continue the task.", { handoffResume: { chain: ["Z"] } })).rejects.toThrow(/handoffResume: .*nothing was run/);
    expect(seen.length === 0, "nothing was dispatched").toBe(true);
  });
});

/** Canonical receipt + public ledger: evidence from B's earlier segment, absent from its pending transcript. */
function carriedCriterionReceipts(): SocietyReceiptCarry {
  const receipt = createSocietyCriterionReceipt({
    status: "unverified",
    societyId: "continuation-society",
    subtaskId: "check-release",
    assignee: "release-reviewer",
    attempt: 1,
    successCriterion: "Release readiness is established.",
    artifact: "Release readiness has not been established.",
    evidence: [],
    reason: "The earlier segment did not verify release readiness."
  });
  const ledger = createSocietyReceiptCarryLedger();
  ledger.record({
    role: "tool", name: "delegate_to_society", toolCallId: "earlier-delegation",
    content: JSON.stringify({ ok: false, executionSucceeded: false, criterionVerificationReceipts: [receipt] })
  });
  const carry = ledger.snapshot();
  expect(carry.messages.length === 1 && societyAnswerQualification([], [], carry)?.unverifiedCriteria === 1,
    "the public ledger holds one real, unverified criterion receipt").toBe(true);
  return carry;
}

async function suspendedInBWithReceipts() {
  const f = fixture();
  const seed = carriedCriterionReceipts();
  let saved: Parameters<RuntimeTurnCommittedHandler>[0] | undefined;
  let suspendedAgent: string | undefined;
  let suspended = false;
  try {
    // Seed the public runtime directly: creating this checkpoint must not depend on app.run's new forwarding.
    await f.app.runtime.run(f.app.getAgent("B"), { input: "Do the task.", sessionId: "continuation" }, {
      receiptCarry: seed,
      onToolApprovalPending: (turn, context) => { saved = structuredClone(turn); suspendedAgent = context.agent.id; }
    });
  } catch (error) {
    suspended = error instanceof Error && error.message === "Approval suspended.";
  }
  expect(suspended && suspendedAgent === "B" && saved !== undefined, "B suspended with a real runtime checkpoint").toBe(true);
  if (saved === undefined) throw new Error("The suspension checkpoint is required.");
  expect(JSON.stringify(saved.receiptCarry) === JSON.stringify(seed), "the pending hook captured the carried receipt unchanged").toBe(true);
  expect(!saved.messages.some((message) => message.toolCallId === "earlier-delegation"), "the receipt survives only in carry, not in the pending transcript").toBe(true);
  expect(f.counts.effects === 1 && f.counts.gates === 0, "B suspended after the first effect and before the gated effect").toBe(true);
  f.seen.length = 0;
  f.approve();
  return { ...f, saved };
}

describe("receiptCarry belongs only to the initial resumed agent (safe-depth #27)", () => {
  it("restores B's captured receipts before its next model call and starts C with no carried receipts", async () => {
    const f = await suspendedInBWithReceipts();
    const commits: { agent: string; carry: SocietyReceiptCarry; modelCalls: number }[] = [];
    const out = await f.app.run("B", { input: "Do the task.", sessionId: "continuation" }, {
      ...resume,
      pendingToolTurn: { index: f.saved.index, messages: f.saved.messages },
      receiptCarry: f.saved.receiptCarry,
      maxHandoffs: 3,
      onTurnCommitted: (turn, context) => { commits.push({ agent: context.agent.id, carry: turn.receiptCarry, modelCalls: f.seen.length }); }
    });
    const b = commits.filter((commit) => commit.agent === "B");
    const c = commits.filter((commit) => commit.agent === "C");
    expect(b.length > 0 && b[0]?.modelCalls === 0, "B commits the restored tool turn before another provider dispatch").toBe(true);
    expect(b.every((commit) => JSON.stringify(commit.carry) === JSON.stringify(f.saved.receiptCarry)), "every B checkpoint retains the captured receipts").toBe(true);
    // C answers without a tool turn, so it may commit no checkpoint; its unqualified answer below is the observable.
    expect(c.every((commit) => JSON.stringify(commit.carry) === JSON.stringify(createSocietyReceiptCarryLedger().snapshot())), "no C checkpoint carries B's receipts").toBe(true);
    expect(f.seen.map((entry) => entry.agent).join(",") === "B,C", "only the resumed B and its new hop C are dispatched").toBe(true);
    expect(f.counts.effects === 1 && f.counts.gates === 1, "the journaled effect is replayed and the gated effect executes once").toBe(true);
    expect(out.content === "C final" && out.metadata?.societyAnswerQualification === undefined, "B's carried receipts do not qualify C's fresh answer").toBe(true);
  });

  it("uses the carried receipt to qualify B's answer when no later hop is routed", async () => {
    const f = await suspendedInBWithReceipts();
    const expected = societyAnswerQualification([], [], f.saved.receiptCarry);
    const out = await f.app.run("B", { input: "Do the task.", sessionId: "continuation" }, {
      ...resume, pendingToolTurn: { index: f.saved.index, messages: f.saved.messages }, receiptCarry: f.saved.receiptCarry, maxHandoffs: 1
    });
    expect(expected !== undefined && typeof out.content === "string" && out.content.includes(expected.answerNotice!), "B's answer carries the notice derived from its restored criterion receipt").toBe(true);
    expect(out.metadata?.societyAnswerQualification !== undefined && out.handoff?.toAgentId === "C", "B's qualified answer surfaces the unrouted handoff").toBe(true);
  });

  it("control: omitting receiptCarry is byte-identical to an empty carry for deterministic resume behavior", async () => {
    const observed: string[] = [];
    for (const withEmptyCarry of [false, true]) {
      const f = await suspendedInB();
      const carries: { agent: string; carry: SocietyReceiptCarry }[] = [];
      const out = await f.app.run("B", { input: "Do the task.", sessionId: "continuation" }, {
        ...resume, pendingToolTurn: f.saved, maxHandoffs: 3,
        ...(withEmptyCarry ? { receiptCarry: createSocietyReceiptCarryLedger().snapshot() } : {}),
        onTurnCommitted: (turn, context) => { carries.push({ agent: context.agent.id, carry: turn.receiptCarry }); }
      });
      expect(carries.length > 0 && carries.every((entry) => entry.carry.messages.length === 0), "ordinary resumed runs carry no receipts").toBe(true);
      expect(out.content === "C final" && out.metadata?.societyAnswerQualification === undefined, "ordinary answers remain unqualified").toBe(true);
      // Compare deterministic public behavior, not generated run/trace ids, timings or journal metadata.
      observed.push(JSON.stringify({
        agent: out.agentId, content: out.content, handoff: out.handoff, chain: out.metadata?.handoffChain,
        messages: out.messages.map(({ role, content, name, toolCallId, toolCalls }) => ({ role, content, name, toolCallId, toolCalls })),
        results: out.toolResults.map(({ id, name, ok, content }) => ({ id, name, ok, content })),
        seen: f.seen, counts: f.counts, carries
      }));
    }
    expect(observed.length === 2 && observed[0] === observed[1], "absent and empty carry produce byte-identical deterministic behavior").toBe(true);
  });
});

describe("receiptCarry as the only run option", () => {
  it.each(["app", "session"] as const)("%s.run recognizes and forwards a lone receiptCarry", async (surface) => {
    const { app, seen } = overloadApp();
    const carry = carriedCriterionReceipts();
    const expected = societyAnswerQualification([], [], carry);
    const out = surface === "app"
      ? await app.run("Continue the task.", { receiptCarry: carry })
      : await app.session({ userId: "resume-user" }).run("Continue the task.", { receiptCarry: carry });
    expect(seen.length === 1 && seen[0]?.agent === "B", "the lone carry option runs the default agent, not an input-named agent").toBe(true);
    expect(expected !== undefined && typeof out.content === "string" && out.content.includes(expected.answerNotice!), "the default agent uses the forwarded receipt in answer qualification").toBe(true);
  });

  it.each(["app", "session"] as const)("%s.runJson refuses receiptCarry before dispatch, even when empty", async (surface) => {
    for (const carry of [carriedCriterionReceipts(), createSocietyReceiptCarryLedger().snapshot()]) {
      const { app, seen } = overloadApp();
      let refused = false;
      try {
        if (surface === "app") await app.runJson("Continue the task.", { receiptCarry: carry });
        else await app.session({ userId: "resume-user" }).runJson("Continue the task.", { receiptCarry: carry });
      } catch (error) {
        refused = error instanceof TypeError && error.message === "runJson cannot restore receiptCarry; use app.run instead.";
      }
      expect(refused, "JSON runs refuse carry state rather than qualify a fresh answer with foreign receipts").toBe(true);
      expect(seen.length === 0, "the carry refusal dispatches no provider call").toBe(true);
    }
  });

  it("reads an owned receiptCarry getter once and never promotes a Proxy get-only value", async () => {
    const carry = carriedCriterionReceipts();
    const owned = overloadApp();
    let reads = 0;
    const out = await owned.app.run("Continue the task.", { get receiptCarry() { reads += 1; return carry; } });
    expect(reads === 1 && out.metadata?.societyAnswerQualification !== undefined, "an owned carry getter is read once and reaches the runtime").toBe(true);
    const phantom = overloadApp();
    const options = new Proxy({}, { get: (target, key, receiver) => key === "receiptCarry" ? carry : Reflect.get(target, key, receiver) });
    const clean = await phantom.app.run("Continue the task.", options);
    expect(phantom.seen.length === 1 && clean.content === "{\"ok\":true}" && clean.metadata?.societyAnswerQualification === undefined, "a Proxy get-only carry cannot qualify the answer").toBe(true);
  });

  it.each(["app", "session"] as const)("%s calls read receiptCarry from a Proxy's descriptor, never its get trap", async (surface) => {
    const carry = carriedCriterionReceipts();
    const empty = createSocietyReceiptCarryLedger().snapshot();
    const trapped = (target: object, answer: unknown): object =>
      new Proxy(target, { get: (holder, key, receiver) => key === "receiptCarry" ? answer : Reflect.get(holder, key, receiver) });
    const run = (app: ReturnType<typeof overloadApp>["app"], options: object) => surface === "app"
      ? app.run("Continue the task.", options as never)
      : app.session({ userId: "resume-user" }).run("Continue the task.", options as never);
    // The descriptor holds undefined: the trap's carry neither qualifies run nor makes runJson refuse.
    const phantom = overloadApp();
    const clean = await run(phantom.app, trapped({ receiptCarry: undefined }, carry));
    expect(phantom.seen.length === 1 && clean.metadata?.societyAnswerQualification === undefined, "a get-trap carry over an undefined descriptor cannot qualify the answer").toBe(true);
    const json = overloadApp();
    let refused = false;
    try {
      const options = trapped({ receiptCarry: undefined }, carry) as never;
      if (surface === "app") await json.app.runJson("Continue the task.", options);
      else await json.app.session({ userId: "resume-user" }).runJson("Continue the task.", options);
    } catch (error) {
      refused = error instanceof TypeError && error.message === "runJson cannot restore receiptCarry; use app.run instead.";
    }
    expect(!refused && json.seen.length >= 1, "runJson does not refuse a carry only the get trap supplies").toBe(true);
    // The descriptor holds the real carry: an empty trap answer cannot erase it.
    const real = overloadApp();
    const kept = await run(real.app, trapped({ receiptCarry: carry }, empty));
    expect(kept.metadata?.societyAnswerQualification !== undefined, "the descriptor's real carry still qualifies the answer").toBe(true);
  });

  it.each(["app", "session"] as const)("%s calls still read signal through the object, as before", async (surface) => {
    const controller = new AbortController();
    controller.abort();
    const options = new Proxy({ signal: undefined }, { get: (holder, key, receiver) => key === "signal" ? controller.signal : Reflect.get(holder, key, receiver) });
    for (const mode of ["run", "runJson"] as const) {
      const { app, seen } = overloadApp();
      let rejected = false;
      try {
        const target = surface === "app" ? app : app.session({ userId: "resume-user" });
        if (mode === "run") await target.run("Continue the task.", options as never);
        else await target.runJson("Continue the task.", options as never);
      } catch {
        rejected = true;
      }
      expect(rejected && seen.length === 0, "an already-aborted signal supplied through the get trap stops the call before any provider dispatch").toBe(true);
    }
  });
});
