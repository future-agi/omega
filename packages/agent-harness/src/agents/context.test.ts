import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { sessionPaths } from "./session-store.js";
import type { OmegaAgentEvent } from "./types.js";

// Deterministic function models only: summary requests are recognised by their metadata purpose.
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function workspace(files = 8): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-context-"))); dirs.push(dir);
  for (let i = 0; i < files; i++) await writeFile(path.join(dir, `f${i}.txt`), `fact-${i}=${"x".repeat(20)}${i}\n`);
  return dir;
}
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
const isSummary = (request: ModelRequest) => request.metadata?.purpose === "omega-agents-compaction";
const text = (request: ModelRequest) => JSON.stringify(request.messages);

/** Reads f0..f(n-1), one per turn, then answers. Summary requests answer with a fixed summary. */
function reader(n: number, summary = "SUMMARY: facts 0..3 were read") {
  let turn = 0;
  return functionModel({ respond: (request) => {
    if (isSummary(request)) return summary;
    const i = turn++;
    return i < n ? { toolCalls: [call(`r${i}`, "file_read", { path: `f${i}.txt` })] } : "done";
  } });
}

describe("Omega Agents context compaction (Phase 2b)", () => {
  it("summarizes older turns once the transcript reaches atMessages; the NEXT request is the compacted transcript and the summary call is counted", async () => {
    const root = await workspace();
    const provider = reader(8);
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxModelCalls: 12, context: { compaction: { atMessages: 12, keepRecentMessages: 4 } } });
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream("Read the facts and report.")) events.push(event);
    const result = (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result;
    expect(result.status).toBe("completed");
    const summaryAt = provider.requests.findIndex(isSummary);
    expect(summaryAt).toBeGreaterThan(0);
    const next = provider.requests[summaryAt + 1]!;
    // The request after the summary call carries the pinned summary and only the recent raw turns.
    expect(next.messages[0]?.role).toBe("system");
    expect(next.messages[1]).toMatchObject({ role: "user" });
    expect(String(next.messages[1]?.content)).toContain("SUMMARY: facts 0..3 were read");
    expect(String(next.messages[1]?.content)).toContain("[Current todos]");
    expect(text(next)).not.toContain("fact-0="); expect(text(next)).toContain("fact-5=");
    expect(text(next)).not.toContain("Read the facts and report.\"},{\"role\":\"assistant\"");
    // The summarizer saw the elided turns, under the summary contract, without tools.
    expect(text(provider.requests[summaryAt]!)).toContain("fact-0="); expect(provider.requests[summaryAt]!.tools).toEqual([]);
    expect(result.modelCalls).toBe(provider.calls);
    expect(result.context).toEqual({ compactions: 1, summarizerCalls: 1, offloaded: 0 });
    expect(events.some((e) => e.type === "context" && e.action === "compacted" && e.when === "after-turn")).toBe(true);
    // Every tool call in every request stays paired with its result.
    for (const request of provider.requests.filter((r) => !isSummary(r))) {
      const calls = request.messages.flatMap((m) => m.toolCalls?.map((c) => c.id) ?? []);
      const results = request.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId);
      expect(results.sort()).toEqual(calls.sort());
    }
    expect(handle.capabilities.find((c) => c.name === "context compaction")?.status).toBe("configured");
    await handle.close();
  });

  it("a named session persists the compaction as a boundary and a fresh handle sends the compacted history", async () => {
    const root = await workspace();
    const first = await createOmegaAgent({ provider: reader(8), workspaceRoot: root, context: { compaction: { atMessages: 12, keepRecentMessages: 4 } } });
    const one = await first.run({ task: "Read the facts and report.", sessionId: "long" });
    await first.close();
    expect(one.status).toBe("completed"); expect(one.session?.durable).toBe(true);
    const stored = JSON.parse(await readFile(sessionPaths(root, "long").state, "utf8"));
    expect(stored.protocol).toBe("omega-agents-session-batteries/v1");
    expect(stored.history[0]).toMatchObject({ role: "user", pinned: true });
    expect(JSON.stringify(stored.history)).not.toContain("fact-0=");
    const recall = functionModel({ respond: () => "recalled" });
    const second = await createOmegaAgent({ provider: recall, workspaceRoot: root, context: { compaction: { atMessages: 12, keepRecentMessages: 4 } } });
    const two = await second.run({ task: "What did you read?", sessionId: "long" });
    expect(two.status).toBe("completed");
    expect(String(recall.requests[0]!.messages[1]?.content)).toContain("SUMMARY: facts 0..3 were read");
    expect(text(recall.requests[0]!)).not.toContain("fact-0=");
    await second.close();
  });

  it("shares ONE model-call budget: a summary is skipped when it would leave no turn, and a run that spends it ends budget_exhausted with the boundary", async () => {
    const root = await workspace();
    const tight = reader(8);
    const handle = await createOmegaAgent({ provider: tight, workspaceRoot: root, maxTurns: 12, maxModelCalls: 8, context: { compaction: { atMessages: 12, keepRecentMessages: 4 } } });
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream({ task: "Read the facts and report.", sessionId: "budget" })) events.push(event);
    const result = (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result;
    // 6 tool turns + 1 summary (it leaves one request) + 1 more turn = 8 sent; the 9th is refused before the provider.
    expect(result.status).toBe("budget_exhausted");
    expect(tight.calls).toBe(8); expect(result.modelCalls).toBe(8); expect(result.context?.summarizerCalls).toBe(1);
    expect(result.budget).toMatchObject({ dimension: "model_calls", limit: 8, used: 8, committed: { sessionId: "budget", durable: true, execution: "idle" }, uncertainWrites: [] });
    expect(result.budget?.continuation).toMatch(/Session "budget" is saved at revision \d+ .*can continue.*maxModelCalls \(CLI --max-model-calls\) above 8/);
    const stored = JSON.parse(await readFile(sessionPaths(root, "budget").state, "utf8"));
    expect(stored.execution.state).toBe("idle"); expect(stored.history[0].pinned).toBe(true);
    expect(stored.history.at(-1).role).toBe("tool");
    // With only one request left after the summary would run, the summary is skipped, not overdrawn.
    const skip = reader(8);
    const lean = await createOmegaAgent({ provider: skip, workspaceRoot: root, maxTurns: 12, maxModelCalls: 6, context: { compaction: { atMessages: 12, keepRecentMessages: 4 } } });
    const skipped: OmegaAgentEvent[] = [];
    for await (const event of lean.stream("Read the facts and report.")) skipped.push(event);
    expect(skip.requests.some(isSummary)).toBe(false);
    expect(skipped.some((e) => e.type === "context" && e.action === "compaction-skipped" && /model-call budget \(6\)/.test(e.reason))).toBe(true);
    expect((skipped.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result).toMatchObject({ status: "budget_exhausted", modelCalls: 6 });
    await Promise.all([handle.close(), lean.close()]);
  });

  it.each(["cancel", "deadline"] as const)("a %s during a hanging summary call settles promptly and keeps the last committed boundary", async (mode) => {
    const root = await workspace();
    let entered!: () => void; const inSummary = new Promise<void>((resolve) => { entered = resolve; });
    let turn = 0;
    const provider = functionModel({ respond: (request) => {
      if (isSummary(request)) { entered(); return new Promise(() => {}); }
      const i = turn++;
      return { toolCalls: [call(`r${i}`, "file_read", { path: `f${i % 8}.txt` })] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxDurationMs: mode === "deadline" ? 1_500 : 60_000, context: { compaction: { atMessages: 12, keepRecentMessages: 4 } } });
    const stop = new AbortController();
    const running = handle.run({ task: "Read.", sessionId: "hang", signal: stop.signal });
    await inSummary;
    const at = Date.now();
    if (mode === "cancel") stop.abort(new Error("stop"));
    const result = await running;
    expect(Date.now() - at).toBeLessThan(mode === "cancel" ? 1_000 : 2_500);
    expect(result.status).toBe(mode === "cancel" ? "canceled" : "timed_out");
    expect(result.session).toMatchObject({ durable: true, execution: "idle" });
    if (mode === "deadline") expect(result.budget).toMatchObject({ dimension: "time", limit: 1_500 });
    const stored = JSON.parse(await readFile(sessionPaths(root, "hang").state, "utf8"));
    expect(stored.history.some((m: { pinned?: boolean }) => m.pinned)).toBe(false);
    expect(stored.history.length).toBeGreaterThanOrEqual(12);
    await handle.close();
  });

  it("compacts a chat-only session's restored history before the first request and persists it at once", async () => {
    const root = await workspace(0);
    const pad = " (details: " + "the palette discussion continues ".repeat(8) + ")";
    const chat = (reply: string) => functionModel({ respond: (request) => isSummary(request) ? "SUMMARY: earlier chat about colours" : reply + pad });
    const options = { workspaceRoot: root, context: { compaction: { atMessages: 8, keepRecentMessages: 2 } } };
    for (let i = 0; i < 4; i++) {
      const handle = await createOmegaAgent({ provider: chat(`answer ${i}`), ...options });
      expect((await handle.run({ task: `colour question ${i}${pad}`, sessionId: "chat" })).status).toBe("completed");
      await handle.close();
    }
    let stored = JSON.parse(await readFile(sessionPaths(root, "chat").state, "utf8"));
    expect(stored.history).toHaveLength(8); expect(stored.history[0].pinned).toBeUndefined();
    const provider = chat("answer 4");
    const handle = await createOmegaAgent({ provider, ...options });
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream({ task: `colour question 4${pad}`, sessionId: "chat" })) events.push(event);
    expect(isSummary(provider.requests[0]!)).toBe(true);
    const first = provider.requests[1]!;
    expect(String(first.messages[1]?.content)).toContain("SUMMARY: earlier chat about colours");
    expect(text(first)).not.toContain("colour question 0"); expect(text(first)).toContain("colour question 3");
    expect(events.find((e) => e.type === "context" && e.action === "compacted")).toMatchObject({ when: "before-run", messagesBefore: 8 });
    stored = JSON.parse(await readFile(sessionPaths(root, "chat").state, "utf8"));
    expect(stored.history[0].pinned).toBe(true); expect(stored.history.map((m: { role: string }) => m.role)).toEqual(["user", "user", "assistant", "user", "assistant"]);
    await handle.close();
  });

  it("keeps approval-gated write call/result pairs intact across compaction and still enforces the hard storage cap with a clear error", async () => {
    const root = await workspace();
    let turn = 0;
    const provider = functionModel({ respond: (request) => {
      if (isSummary(request)) return "SUMMARY: wrote one file, one write denied";
      const i = turn++;
      if (i === 0) return { toolCalls: [call("w-ok", "file_write", { path: "out.txt", content: "approved" }), call("w-no", "file_write", { path: "no.txt", content: "denied" })] };
      return i < 7 ? { toolCalls: [call(`r${i}`, "file_read", { path: `f${i}.txt` })] } : "done";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: (r) => r.callId === "w-ok", context: { compaction: { atMessages: 10, keepRecentMessages: 4 } } });
    const result = await handle.run({ task: "Write, read, report.", sessionId: "pairs" });
    expect(result.status).toBe("completed"); expect(result.context?.compactions).toBeGreaterThan(0);
    expect(await readFile(path.join(root, "out.txt"), "utf8")).toBe("approved");
    for (const request of provider.requests.filter((r) => !isSummary(r))) {
      const calls = request.messages.flatMap((m) => m.toolCalls?.map((c) => c.id) ?? []);
      expect(request.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId).sort()).toEqual(calls.sort());
    }
    await handle.close();
    // A summarizer that never answers cannot keep the session below the cap: the cap refuses clearly.
    const silent = functionModel({ respond: (request) => isSummary(request) ? "" : { toolCalls: [call(`x${Math.random()}`, "file_read", { path: "f1.txt" })] } });
    const capped = await createOmegaAgent({ provider: silent, workspaceRoot: root, maxSessionMessages: 20, maxModelCalls: 40, maxTurns: 40, context: { compaction: { atMessages: 10, keepRecentMessages: 4, maxSummaryCalls: 8, maxConsecutiveFailures: 8 } } });
    const over = await capped.run({ task: "loop", sessionId: "cap" });
    expect(over.status).toBe("failed"); expect(over.error).toMatch(/maxSessionMessages 20.*compaction is configured \(at 10 messages/);
    await capped.close();
  });

  it("thresholds are run policy, not session identity: a session continues under new caps, but not without its batteries", async () => {
    const root = await workspace();
    const a = await createOmegaAgent({ provider: reader(2), workspaceRoot: root, context: { compaction: true } });
    expect((await a.run({ task: "Read two.", sessionId: "tune" })).status).toBe("completed"); await a.close();
    const b = await createOmegaAgent({ provider: reader(0), workspaceRoot: root, maxSessionMessages: 900, context: { compaction: { atTokens: 50_000, keepRecentMessages: 6 } } });
    expect((await b.run({ task: "Continue.", sessionId: "tune" })).status).toBe("completed"); await b.close();
    const c = await createOmegaAgent({ provider: reader(0), workspaceRoot: root });
    await expect(c.run({ task: "Continue.", sessionId: "tune" })).rejects.toMatchObject({ code: "mismatch", message: expect.stringMatching(/features \{"compaction":\{\},"memory":\{"scope":"default","auto":true\}\}/) });
    await c.close();
  });
});
