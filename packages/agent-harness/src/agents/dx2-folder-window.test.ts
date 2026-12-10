// Tests-first qualification revision; NOT_RUN at creation. No live model calls.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { estimateContextTokens, type Message, type ModelProvider, type ModelRequest } from "@omega/core";
import { createOmegaAgent } from "./index.js";
import { AgentContextManager, resolveContextOptions } from "./context.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
const isSummary = (r: ModelRequest) => r.metadata?.purpose === "omega-agents-compaction";
const provider = (window: number, generate: ModelProvider["generate"]): ModelProvider => ({
  id: "folder-window-fixture", supports: ["text"], limits: { inputTokens: { value: window, source: "catalog" } }, generate
});
const turn = (i: number) => `turn-${i}:` + "x".repeat(4_000);
const hooks = { onCompacted: async () => {}, emit: () => {} };
const anchor = { systemPrompt: "instructions", goal: "continue", constraints: [] };

describe("folder compaction trigger is not the model window", () => {
  it("sends all eight retained turns after adopting a summary of restored named history", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "dx2-folder-window-"))); dirs.push(root);
    let answer = 1;
    const seed = await createOmegaAgent({ provider: provider(32_000, async () => ({ content: turn(answer++ * 2 - 1) })),
      workspaceRoot: root, context: { compaction: { atTokens: 1_000_000, atMessages: 100, keepRecentMessages: 8 } } });
    try {
      for (let i = 0; i < 6; i++) expect((await seed.run({ task: turn(i * 2), sessionId: "retained" })).status).toBe("completed");
    } finally { await seed.close(); }
    const requests: ModelRequest[] = [];
    const next = await createOmegaAgent({ provider: provider(32_000, async (r) => {
      requests.push(r); return { content: isSummary(r) ? "SUMMARY: turns zero through three." : "done" };
    }), workspaceRoot: root, context: { compaction: { atTokens: 4_000, keepRecentMessages: 8 } } });
    try {
      const result = await next.run({ task: "Continue.", sessionId: "retained" });
      expect(result.status).toBe("completed"); expect(result.context?.compactions).toBe(1);
      expect(isSummary(requests[0]!)).toBe(true);
      const primary = requests.find((r) => !isSummary(r))!;
      expect(estimateContextTokens(primary.messages)).toBeGreaterThan(4_000);
      expect(estimateContextTokens(primary.messages)).toBeLessThan(32_000);
      expect(primary.messages.filter((m) => typeof m.content === "string" && m.content.startsWith("turn-")).map((m) => m.content))
        .toEqual(Array.from({ length: 8 }, (_, i) => turn(i + 4)));
      expect(JSON.stringify(primary.messages)).toContain("SUMMARY: turns zero through three.");
      expect(JSON.stringify(primary.messages)).not.toContain("[EARLIER IN THIS TASK]");
    } finally { await next.close(); }
  });

  it("preserves fitting recent-only history above the trigger without a helper", async () => {
    const policy = resolveContextOptions({ compaction: { atTokens: 4_000, keepRecentMessages: 8 } }, 400).compaction!();
    const model = provider(32_000, async () => { throw new Error("unexpected provider request"); });
    const manager = new AgentContextManager(policy, hooks, async () => { throw new Error("unexpected summary"); }, undefined, undefined, model);
    const messages: Message[] = [{ role: "system", content: anchor.systemPrompt }, ...Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, content: turn(i) }))];
    const before = JSON.stringify(messages);
    const view = await manager.assemble({ turn: 2, anchor, messages });
    expect(view.turnMessages).toEqual(messages); expect(view.engaged).toBe(false);
    expect(JSON.stringify(messages)).toBe(before);
  });

  it("still bounds a true model overflow independently of a large compaction trigger", async () => {
    const policy = resolveContextOptions({ compaction: { atTokens: 1_000_000, keepRecentMessages: 2 } }, 400).compaction!();
    const model = provider(4_096, async () => { throw new Error("unexpected provider request"); });
    const manager = new AgentContextManager(policy, hooks, undefined, undefined, undefined, model);
    const messages: Message[] = [{ role: "system", content: anchor.systemPrompt }, ...Array.from({ length: 18 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, content: `item-${i}:` + "x".repeat(1_200) }))];
    const before = JSON.stringify(messages);
    const view = await manager.assemble({ turn: 2, anchor, messages, promptOverheadTokens: 512 });
    expect(estimateContextTokens(view.turnMessages) + 512).toBeLessThanOrEqual(4_096);
    expect(view.engaged).toBe(false); expect(JSON.stringify(messages)).toBe(before);
  });
});
