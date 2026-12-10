import { describe, expect, it } from "vitest";
import { assembleOrganizedContext, estimateContextTokens, partitionForOrganizedCompaction, planContextCompaction } from "./context-budget.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { withCallBudget } from "./testing/call-budget.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryPromptRegistry, createPromptVersion, renderPromptVersion, diffPromptVersions } from "./prompts.js";
import { createOmega } from "./framework.js";
import type { Message, ModelRequest } from "./types.js";

const msg = (role: Message["role"], content: string, extra: Partial<Message> = {}): Message => ({ id: `${role}-${content}`, role, content, ...extra }) as Message;
const req = (): ModelRequest => ({ agent: { id: "a", name: "a", instructions: "x", model: "m" }, messages: [msg("user", "hi")] }) as ModelRequest;

function lcg(seed: number) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe("context compaction (short-term memory)", () => {
  it("property: the plan is a lossless, order-preserving, tool-unit-safe split that keeps at least keepRecent when it compacts", () => {
    const rand = lcg(7);
    for (let i = 0; i < 300; i += 1) {
      const messages: Message[] = [];
      const turns = Math.floor(rand() * 12);
      for (let k = 0; k < turns; k += 1) {
        messages.push(msg("user", "x".repeat(Math.floor(rand() * 400)) + k));
        const results = Math.floor(rand() * 4); // 0 = plain answer, 1-3 = parallel tool calls
        if (results === 0) messages.push(msg("assistant", `a${k}`));
        else {
          messages.push(msg("assistant", `a${k}`, { toolCalls: Array.from({ length: results }, (_, j) => ({ id: `c${k}-${j}`, name: "t", arguments: {} })) }));
          for (let j = 0; j < results; j += 1) messages.push(msg("tool", `r${k}-${j}`, { toolCallId: `c${k}-${j}` }));
        }
      }
      const keepRecent = Math.floor(rand() * 8);
      const maxTokens = Math.floor(rand() * 600);
      const plan = planContextCompaction(messages, { maxTokens, keepRecent });
      expect([...plan.toSummarize, ...plan.keep]).toEqual(messages);
      if (plan.toSummarize.length > 0) {
        expect(plan.keep.length).toBeGreaterThanOrEqual(keepRecent);
        expect(plan.overBudget).toBe(true);
      }
      const summarized = new Set(plan.toSummarize.flatMap((m) => (m.toolCalls ?? []).map((c) => c.id)));
      for (const m of plan.keep) if (m.role === "tool") expect(summarized.has(m.toolCallId as string)).toBe(false);
      expect(plan.overBudget).toBe(estimateContextTokens(messages) > maxTokens);
    }
  });

  it("regression: a split that lands on a tool result keeps the assistant call with it", () => {
    const messages = [
      msg("user", "go"),
      msg("assistant", "calling", { toolCalls: [{ id: "c1", name: "t", arguments: {} }] }),
      msg("tool", "result", { toolCallId: "c1" }),
      msg("assistant", "done")
    ];
    const plan = planContextCompaction(messages, { maxTokens: 1, keepRecent: 2 });
    expect(plan.keep.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
    expect(plan.toSummarize.map((m) => m.role)).toEqual(["user"]);
  });

  it("does not compact under budget unless forced, and force compacts", () => {
    const messages = Array.from({ length: 10 }, (_, k) => msg("user", `m${k}`));
    expect(planContextCompaction(messages, { maxTokens: 10_000 }).toSummarize).toEqual([]);
    expect(planContextCompaction(messages, { maxTokens: 10_000, force: true, keepRecent: 2 }).toSummarize).toHaveLength(8);
  });

  it("organized partition: never orphans a (parallel) tool result, and pins the anchor", () => {
    const rand = lcg(11);
    for (let i = 0; i < 200; i += 1) {
      const body: Message[] = [];
      for (let k = 0; k < 4 + Math.floor(rand() * 12); k += 1) {
        const n = 1 + Math.floor(rand() * 3);
        body.push(msg("assistant", `a${k}`, { toolCalls: Array.from({ length: n }, (_, j) => ({ id: `c${k}-${j}`, name: "t", arguments: {} })) }));
        for (let j = 0; j < n; j += 1) body.push(msg("tool", `r${k}-${j}`, { toolCallId: `c${k}-${j}` }));
      }
      const all = [msg("system", "sys"), ...body];
      const part = partitionForOrganizedCompaction(all, Math.floor(rand() * 7));
      expect(part.anchor.map((m) => m.role)).toEqual(["system"]);
      expect([...part.anchor, ...part.toSummarize, ...part.recent]).toEqual(all);
      const summarized = new Set(part.toSummarize.flatMap((m) => (m.toolCalls ?? []).map((c) => c.id)));
      for (const m of part.recent) if (m.role === "tool") expect(summarized.has(m.toolCallId as string)).toBe(false);
    }
  });

  it("organized partition with keepRecent 0 summarizes the whole body instead of crashing", () => {
    const all = [msg("system", "s"), msg("user", "a"), msg("assistant", "b")];
    const part = partitionForOrganizedCompaction(all, 0);
    expect(part.toSummarize.map((m) => m.content)).toEqual(["a", "b"]);
    expect(part.recent).toEqual([]);
  });

  it("assemble: a blank summary injects nothing; a summary lands between anchor and recent with pointers", () => {
    const anchor = [msg("system", "sys")];
    const recent = [msg("user", "last")];
    expect(assembleOrganizedContext({ anchor, progressSummary: "   ", recent })).toEqual([...anchor, ...recent]);
    const out = assembleOrganizedContext({ anchor, progressSummary: "did X", recent, memoryPointers: ["mem://1", " "] });
    expect(out).toHaveLength(3);
    expect(String(out[1]!.content)).toContain("did X");
    expect(String(out[1]!.content)).toContain("mem://1");
    expect(out[0]).toBe(anchor[0]);
    expect(out[2]).toBe(recent[0]);
  });

  it("a second pass folds the earlier summary instead of stacking summaries", () => {
    const first = assembleOrganizedContext({ anchor: [msg("system", "s")], progressSummary: "S1", recent: [msg("user", "a"), msg("assistant", "b"), msg("user", "c")] });
    const again = partitionForOrganizedCompaction(first, 1);
    expect(again.priorSummary).toBeDefined();
    expect(again.toSummarize.some((m) => String(m.content).includes("S1"))).toBe(false);
  });
});

describe("agent loop: wrappers and middleware", () => {
  it("withCallBudget refuses call maxCalls+1 before the provider sees it", async () => {
    const inner = scriptedModel({ turns: ["a", "b", "c"] });
    const b = withCallBudget(inner, { maxCalls: 2 });
    await b.generate(req());
    await b.generate(req());
    await expect(b.generate(req())).rejects.toThrow();
    expect(inner.calls).toBe(2);
  });

  it("retry wrapper retries a transient failure with the policy's delays, and does not retry a client error", async () => {
    const delays: number[] = [];
    const transient = Object.assign(new Error("overloaded"), { status: 503 });
    const inner = scriptedModel({ turns: [transient, transient, "ok"] });
    const retrying = createRetryingModelProvider(inner, { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 1000, sleep: async (ms) => { delays.push(ms); }, isAdditionalReplaySafe: () => true });
    expect((await retrying.generate(req())).content).toBe("ok");
    expect(inner.calls).toBe(3);
    expect(delays).toEqual([10, 20]);

    const client = Object.assign(new Error("bad request"), { status: 400 });
    const inner2 = scriptedModel({ turns: [client, "never"] });
    const r2 = createRetryingModelProvider(inner2, { maxRetries: 3, sleep: async () => {}, isAdditionalReplaySafe: () => true });
    await expect(r2.generate(req())).rejects.toThrow("bad request");
    expect(inner2.calls).toBe(1);
  });

  it("by default a bare 503 is not replayed unless the error is marked replaySafe", async () => {
    const bare = Object.assign(new Error("overloaded"), { status: 503 });
    const inner = scriptedModel({ turns: [bare, "ok"] });
    await expect(createRetryingModelProvider(inner, { maxRetries: 2, sleep: async () => {} }).generate(req())).rejects.toThrow("overloaded");
    expect(inner.calls).toBe(1);
    const safe = Object.assign(new Error("dns"), { status: 503, replaySafe: true });
    const inner2 = scriptedModel({ turns: [safe, "ok"] });
    expect((await createRetryingModelProvider(inner2, { maxRetries: 2, sleep: async () => {} }).generate(req())).content).toBe("ok");
    expect(inner2.calls).toBe(2);
  });

  it("retry wrapper stops after maxRetries and surfaces the last error", async () => {
    const transient = Object.assign(new Error("still down"), { status: 503 });
    const inner = scriptedModel({ turns: [transient, transient, transient, transient, "no"] });
    const r = createRetryingModelProvider(inner, { maxRetries: 2, sleep: async () => {}, isAdditionalReplaySafe: () => true });
    await expect(r.generate(req())).rejects.toThrow("still down");
    expect(inner.calls).toBe(3);
  });

  it("a wrapper applied outside another sees the inner failure only after the inner retries are spent", async () => {
    const transient = Object.assign(new Error("flaky"), { status: 503 });
    const inner = scriptedModel({ turns: [transient, "ok"] });
    const order: string[] = [];
    const retrying = createRetryingModelProvider(inner, { maxRetries: 1, sleep: async () => { order.push("sleep"); }, isAdditionalReplaySafe: () => true });
    const outer = withCallBudget(retrying, { maxCalls: 1 });
    expect((await outer.generate(req())).content).toBe("ok");
    expect(order).toEqual(["sleep"]);
    expect(outer.calls).toBe(1); // the budget counts the caller's call, not the physical retry
  });
});

describe("prompts", () => {
  it("renders variables, applies defaults, coerces types, and refuses a missing required variable", () => {
    const v = createPromptVersion({
      name: "Greeter",
      template: "Hi {{name}}, you are {{age}}. Tone: {{tone}}",
      variables: [
        { name: "name", type: "string", required: true },
        { name: "age", type: "number", required: true },
        { name: "tone", type: "string", required: false, defaultValue: "warm" }
      ]
    });
    const r = renderPromptVersion(v, { name: "Ada", age: "36" as never });
    expect(r.rendered).toBe("Hi Ada, you are 36. Tone: warm");
    expect(r.defaultedVariables).toEqual(["tone"]);
    expect(() => renderPromptVersion(v, { name: "Ada" })).toThrow(/Missing required prompt variables: age/);
    expect(() => renderPromptVersion(v, { name: "Ada", age: "old" as never })).toThrow();
  });

  it("is deterministic: same version and values give the same render id; a changed template changes the fingerprint", () => {
    const a = createPromptVersion({ name: "P", template: "Hello {{x}}" });
    const b = createPromptVersion({ name: "P", template: "Hello {{x}}" });
    const c = createPromptVersion({ name: "P", template: "Hello there {{x}}" });
    expect(renderPromptVersion(a, { x: "1" }).rendered).toBe(renderPromptVersion(b, { x: "1" }).rendered);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);
    expect(diffPromptVersions(a, c).changes.some((i) => i.status === "changed")).toBe(true);
  });

  it("refuses a blank name, a blank template and duplicate variable declarations", () => {
    expect(() => createPromptVersion({ name: "  ", template: "x" })).toThrow();
    expect(() => createPromptVersion({ name: "n", template: "" })).toThrow();
    expect(() => createPromptVersion({ name: "n", template: "{{a}}", variables: [{ name: "a", type: "string", required: true }, { name: "a", type: "string", required: true }] })).toThrow();
  });

  it("a registry keeps versions in order and the template reaches the model as the system prompt", async () => {
    const reg = new InMemoryPromptRegistry();
    const v1 = await reg.createVersion({ name: "Bot", template: "You are v1." });
    const v2 = await reg.createVersion({ name: "Bot", template: "You are v2.", previousVersionId: v1.id });
    expect((await reg.listVersions({ promptId: v1.promptId })).map((v) => v.id)).toEqual([v1.id, v2.id]);
    const model = scriptedModel({ turns: ["ok"] });
    const app = createOmega({ providers: [model], agents: [{ id: "a", name: "a", instructions: renderPromptVersion(v2).rendered, model: model.id }], defaultAgent: "a" });
    await app.run("hi");
    expect(JSON.stringify(model.requests[0]!.messages[0])).toContain("You are v2.");
  });
});
