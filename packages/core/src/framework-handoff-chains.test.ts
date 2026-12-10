import { describe, expect, it } from "vitest";
import { OMEGA_HANDOFF_TOOL_NAME, agent, createOmega, type ModelProvider, type ModelRequest } from "./index.js";

/**
 * Handoff chains through app.run: three hops, a hand-back, a loop that only the hop limit stops, the
 * context each hop is shown, cancellation between hops, and many runs at once.
 */
interface Seen { readonly agent: string; readonly lastUser: string; readonly history: number; readonly payload: unknown }

/** A model whose per-agent script says whom to hand to (or the final answer). */
function scripted(script: Record<string, string[]>, seen: Seen[] = []): ModelProvider {
  const turns = new Map<string, number>();
  return {
    id: "chain-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const id = request.agent.id;
      const turn = turns.get(id) ?? 0;
      turns.set(id, turn + 1);
      const last = [...request.messages].reverse().find((m) => m.role === "user");
      seen.push({
        agent: id,
        lastUser: typeof last?.content === "string" ? last.content : JSON.stringify(last?.content),
        history: request.messages.length,
        payload: request.metadata?.handoffPayload
      });
      const next = script[id]?.[turn];
      if (next === undefined) return { content: `${id} final` };
      if (next.startsWith("answer:")) return { content: next.slice(7) };
      const [to, reason] = next.split("|");
      return { content: `${id} passing`, toolCalls: [{ id: `h-${id}-${turn}`, name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: to, reason: reason ?? "next" } }] };
    }
  };
}

function team(model: ModelProvider, handoffs: Record<string, string[]>) {
  return createOmega({
    providers: [model],
    agents: Object.entries(handoffs).map(([id, to]) => agent({ id, name: id, instructions: `You are ${id}.`, model: model.id, ...(to.length ? { handoffs: to } : {}) })),
    defaultAgent: Object.keys(handoffs)[0]!
  });
}

describe("handoff chains", () => {
  it("routes a three-hop chain a -> b -> c and reports the full chain", async () => {
    const seen: Seen[] = [];
    const app = team(scripted({ a: ["b|to b"], b: ["c|to c"] }, seen), { a: ["b"], b: ["c"], c: [] });
    const out = await app.run("start", { maxHandoffs: 5 });
    expect(out.agentId).toBe("c");
    expect(out.content).toBe("c final");
    expect(out.metadata?.handoffChain).toEqual(["a", "b", "c"]);
    expect(seen.map((s) => s.agent)).toEqual(["a", "b", "c"]);
    // each later hop is shown strictly more conversation than the one before it
    expect(seen[2]!.history).toBeGreaterThan(seen[1]!.history);
    expect(seen[1]!.history).toBeGreaterThan(seen[0]!.history);
  });

  it("hands back: a -> b -> a ends on the first agent, which answers the second time", async () => {
    const app = team(scripted({ a: ["b|check", "answer:a wraps up"], b: ["a|back to you"] }), { a: ["b"], b: ["a"] });
    const out = await app.run("start", { maxHandoffs: 3 });
    expect(out.metadata?.handoffChain).toEqual(["a", "b", "a"]);
    expect(out.agentId).toBe("a");
    expect(out.content).toBe("a wraps up");
    expect(out.handoff).toBeUndefined();
  });

  it.each([0, 1, 2, 3, 6])("a ping-pong loop stops after exactly maxHandoffs=%i hops and surfaces the unrouted handoff", async (limit) => {
    const never = Array.from({ length: 20 }, () => "x|again");
    const app = team(scripted({ a: never.map(() => "b|loop"), b: never.map(() => "a|loop") }), { a: ["b"], b: ["a"] });
    const out = await app.run("start", { maxHandoffs: limit });
    const chain = (out.metadata?.handoffChain as string[] | undefined) ?? ["a"];
    expect(chain).toHaveLength(limit + 1);
    expect(chain.every((id, i) => id === (i % 2 === 0 ? "a" : "b"))).toBe(true);
    // the limit is not a block: the last handoff stays surfaced with no blocked reason
    expect(out.handoff).toBeDefined();
    expect(out.metadata?.handoffBlocked).toBeUndefined();
  });

  it("shows the target the original request and the source's reason, not only the reason", async () => {
    const seen: Seen[] = [];
    const app = team(scripted({ a: ["b|needs the refund desk"] }, seen), { a: ["b"], b: [] });
    await app.run("Refund order 8841 please", { maxHandoffs: 1 });
    const hop = seen.find((s) => s.agent === "b")!;
    expect(hop.lastUser).toContain("Refund order 8841 please");
    expect(hop.lastUser).toContain("needs the refund desk");
  });

  it("a refusal midway keeps the work done so far: a -> b routed, b -> c outside b's allowlist is never offered", async () => {
    const app = team(scripted({ a: ["b|go"], b: ["c|go"] }), { a: ["b"], b: ["a"], c: [] });
    const out = await app.run("start", { maxHandoffs: 5 });
    expect(out.agentId).toBe("b");
    expect(out.metadata?.handoffChain).toEqual(["a", "b"]);
    // the runtime refuses a model-requested target outside the allowlist, so nothing is surfaced to route
    expect(out.handoff).toBeUndefined();
    expect(out.metadata?.handoffChain).not.toContain("c");
  });

  it("stops the chain when the caller aborts between hops: the next agent never runs", async () => {
    const controller = new AbortController();
    const ran: string[] = [];
    const inner = scripted({ a: ["b|go"], b: ["c|go"] });
    const model: ModelProvider = {
      id: inner.id,
      supports: ["text"],
      async generate(request) {
        ran.push(request.agent.id);
        if (request.agent.id === "b") controller.abort();
        return inner.generate(request);
      }
    };
    const app = team(model, { a: ["b"], b: ["c"], c: [] });
    const settled = await app.run("start", { maxHandoffs: 5, signal: controller.signal }).then(() => "resolved", (error: unknown) => (error instanceof Error ? error.name + ":" + error.message : "rejected"));
    // b did run (it is where the abort fired), c never did, and the run did not carry on as if nothing happened
    expect(ran).toEqual(["a", "b"]);
    expect(settled).not.toBe("resolved");
  });

  it("keeps 12 concurrent chains apart: each run ends on its own target with its own request", async () => {
    const model: ModelProvider = {
      id: "echo-chain",
      supports: ["text"],
      async generate(request: ModelRequest) {
        await new Promise((r) => setTimeout(r, Math.random() * 10));
        const first = request.messages.find((m) => m.role === "user");
        const text = typeof first?.content === "string" ? first.content : "";
        if (request.agent.id === "front") {
          const to = text.includes("odd") ? "odd" : "even";
          return { content: "passing", toolCalls: [{ id: "h", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: to, reason: "route" } }] };
        }
        return { content: `${request.agent.id}:${text.match(/job-\d+/)?.[0]}` };
      }
    };
    const app = team(model, { front: ["odd", "even"], odd: [], even: [] });
    const outs = await Promise.all(Array.from({ length: 12 }, (_, i) => app.run(`job-${i} ${i % 2 ? "odd" : "even"}`, { maxHandoffs: 1 })));
    outs.forEach((out, i) => expect(out.content).toBe(`${i % 2 ? "odd" : "even"}:job-${i}`));
  });

  it.each([[-1, 0], [Number.NaN, 0], [0.9, 0], [1.5, 1], [2.9, 2]])("treats maxHandoffs=%s as %i hops: a fraction rounds down, a negative or NaN routes nothing", async (limit, expected) => {
    const loop = Array.from({ length: 6 }, () => "x");
    const app = team(scripted({ a: loop.map(() => "b|go"), b: loop.map(() => "a|go") }), { a: ["b"], b: ["a"] });
    const out = await app.run("start", { maxHandoffs: limit });
    const hops = ((out.metadata?.handoffChain as string[] | undefined) ?? ["a"]).length - 1;
    expect(hops).toBe(expected);
  });

  it.each([Infinity, -Infinity, "3" as unknown as number, {} as unknown as number])(
    "rejects maxHandoffs=%j with a RangeError before any unbounded loop can start",
    async (limit) => {
      let calls = 0;
      const base = scripted({ a: Array(50).fill("b|go"), b: Array(50).fill("a|go") });
      const counting: ModelProvider = { id: base.id, supports: ["text"], async generate(r) { calls += 1; return base.generate(r); } };
      const app = team(counting, { a: ["b"], b: ["a"] });
      await expect(app.run("start", { maxHandoffs: limit })).rejects.toThrow(RangeError);
      expect(calls).toBeLessThanOrEqual(1);
    }
  );

  it("carries the provider-set handoff payload to the target in the request metadata", async () => {
    const seen: Seen[] = [];
    const inner = scripted({}, seen);
    const model: ModelProvider = {
      id: inner.id,
      supports: ["text"],
      async generate(request) {
        if (request.agent.id === "a") {
          seen.push({ agent: "a", lastUser: "", history: 0, payload: request.metadata?.handoffPayload });
          return { content: "passing", handoff: { toAgentId: "b", reason: "with data", payload: { orderId: 8841 } } };
        }
        return inner.generate(request);
      }
    };
    const app = team(model, { a: ["b"], b: [] });
    await app.run("start", { maxHandoffs: 1 });
    expect(seen.find((s) => s.agent === "a")!.payload).toBeUndefined();
    expect(seen.find((s) => s.agent === "b")!.payload).toEqual({ orderId: 8841 });
  });

  it("the third agent sees the request in full once: an earlier hop's turn is cut down to its note", async () => {
    const inner = scripted({ a: ["b|first-hop-reason"], b: ["c|second-hop-reason"] });
    let atC: Array<{ role: string; content: unknown }> = [];
    const probe: ModelProvider = {
      id: "probe",
      supports: ["text"],
      async generate(r) {
        if (r.agent.id === "c") atC = r.messages.map((m) => ({ role: m.role, content: m.content }));
        return inner.generate(r);
      }
    };
    await team(probe, { a: ["b"], b: ["c"], c: [] }).run("REQUEST-8841-IN-FULL", { maxHandoffs: 5 });
    const users = atC.filter((m) => m.role === "user").map((m) => String(m.content));
    // the first hop's user turn (b's) carries only its note; the full request appears in the original turn and c's own turn
    expect(users.filter((u) => u.includes("REQUEST-8841-IN-FULL")).length).toBe(2);
    expect(users.some((u) => u.includes("first-hop-reason") && !u.includes("REQUEST-8841-IN-FULL"))).toBe(true);
    expect(users.some((u) => u.includes("second-hop-reason") && u.includes("REQUEST-8841-IN-FULL"))).toBe(true);
  });
});
