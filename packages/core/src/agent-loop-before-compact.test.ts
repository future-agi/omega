import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, RuntimeContextManager, ToolRegistry, defineTool, type AgentSpec, type Message, type MonitorThresholds } from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

/** `onBeforeCompact` runs before each compaction a run is about to apply; `false` skips that one. */
const compactOnly: MonitorThresholds = {
  compactAtTokenFraction: 0.0001,
  consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 1_000_000,
  stallTurns: 1_000_000,
  maxFreshStarts: 0
};
const pad = (k: number) => `filler line ${k} `.repeat(30);
const history: Message[] = Array.from({ length: 14 }, (_, k) =>
  k % 2 === 0 ? ({ role: "user", content: k === 0 ? "The vault code is KESTREL-9921. " + pad(k) : pad(k) } as Message) : ({ role: "assistant", content: pad(k) } as Message)
);
// Read-only: a compaction has no step to list, which would take more room than the second one saves here.
const ping = defineTool({ name: "ping", description: "d", annotations: { readOnly: true }, inputSchema: { type: "object", properties: {} }, execute: async () => ({ pong: true }) });
const spec = (model: string): AgentSpec => ({ id: "a", name: "a", instructions: "x", model, tools: ["ping"] });
const call = (id: string) => ({ toolCalls: [{ id, name: "ping", arguments: {} }] });

function setup() {
  const model = scriptedModel({ turns: [call("c1"), call("c2"), "the vault code was KESTREL-9921"] });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register(ping),
    trace,
    maxTurns: 6,
    contextManager: new RuntimeContextManager({
      thresholds: compactOnly,
      windowMax: 100_000,
      compactionKeepRecent: 2,
      transcriptSummarizer: async () => "PROGRESS: the user said the vault code is KESTREL-9921."
    })
  });
  return { model, trace, runtime };
}
const compactions = (trace: InMemoryTraceSink) => trace.events.filter((event) => event.kind === "context.compacted").length;
const run = (s: ReturnType<typeof setup>, onBeforeCompact?: unknown) =>
  s.runtime.run(spec(s.model.id), { input: "what was the vault code?", history, sessionId: "before-compact" }, (onBeforeCompact === undefined ? {} : { onBeforeCompact }) as never);

describe("onBeforeCompact", () => {
  it("skips exactly one compaction when it returns false once, and the run continues", async () => {
    const base = setup();
    await run(base);
    const total = compactions(base.trace);
    expect(total).toBeGreaterThanOrEqual(2);

    const s = setup();
    const calls: unknown[] = [];
    const out = await run(s, (ctx: unknown) => { calls.push(ctx); return calls.length === 1 ? false : undefined; });
    expect(out.content).toContain("KESTREL-9921");
    expect(calls.length).toBe(total);
    expect(compactions(s.trace)).toBe(total - 1);
    expect(s.trace.events.filter((event) => event.kind === ("context.compaction_skipped" as never)).length).toBe(1);
  });

  it("passes a value-free context: ids and counts, no message text", async () => {
    const s = setup();
    const calls: unknown[] = [];
    await run(s, (ctx: unknown) => { calls.push(ctx); });
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const text = JSON.stringify(calls);
    expect(text).not.toContain("KESTREL");
    expect(text).not.toContain("filler line");
    expect(calls[0]).toMatchObject({ agentId: "a", turn: expect.any(Number), messageCount: expect.any(Number), runId: expect.any(String) });
  });

  it("compacts as usual when it returns true or nothing", async () => {
    const base = setup();
    await run(base);
    const total = compactions(base.trace);
    for (const answer of [true, undefined]) {
      const s = setup();
      await run(s, () => answer);
      expect(compactions(s.trace)).toBe(total);
    }
  });

  it("catches a throw: the compaction still happens, the run completes, and the failure is traced without its message", async () => {
    const base = setup();
    await run(base);
    const s = setup();
    const out = await run(s, () => { throw new Error("COMPACT-HOOK-SECRET"); });
    expect(out.content).toContain("KESTREL-9921");
    expect(compactions(s.trace)).toBe(compactions(base.trace));
    const failures = s.trace.events.filter((event) => event.kind === ("hook.failed" as never));
    expect(failures.length).toBeGreaterThanOrEqual(1);
    expect(failures[0]!.data.hook).toBe("onBeforeCompact");
    expect(JSON.stringify(failures)).not.toContain("COMPACT-HOOK-SECRET");
  });
});
