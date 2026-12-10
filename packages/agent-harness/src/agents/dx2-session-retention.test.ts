// Tests-first qualification revision; NOT_RUN at creation. Scripted providers only.
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./index.js";
import { sessionPaths } from "./session-store.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
const isSummary = (r: ModelRequest) => r.metadata?.purpose === "omega-agents-compaction";
async function workspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dx2-session-retention-"))); dirs.push(root);
  return root;
}
async function history(root: string, id: string) {
  return JSON.parse(await readFile(sessionPaths(root, id).state, "utf8")).history as { role: string; content: string; pinned?: boolean }[];
}

describe("DX2 unread history and chat-only failure stops", () => {
  it("refuses a 108k older span instead of deleting its unread middle, including after reopen", async () => {
    const root = await workspace(); const sessionId = "middle";
    const canary = "MIDDLE_ONLY_CONSTRAINT_keep_the_cobalt_receipt";
    let turn = 0;
    const seed = functionModel({ respond: () => {
      const i = turn++;
      return i === 0 ? "a".repeat(54_000) : "recent answer";
    } });
    const first = await createOmegaAgent({ provider: seed, workspaceRoot: root,
      context: { compaction: { atTokens: 1_000_000, atMessages: 100, keepRecentMessages: 2 } } });
    try {
      // One oversized pair is initially the retained recent block, not yet an older span.
      // The next small pair ages it into a genuinely oversized restored 108k older span.
      for (const task of ["u".repeat(25_000) + canary + "u".repeat(29_000), "recent question"])
        expect((await first.run({ task, sessionId })).status).toBe("completed");
    } finally { await first.close(); }
    const before = await history(root, sessionId);
    const older = before.slice(0, -2).map((m) => `[${m.role}] ${m.content}`).join("\n");
    expect(older.length).toBeGreaterThan(64_000); expect(older.length).toBeLessThan(120_000);
    expect(older.indexOf(canary)).toBeGreaterThan(16_000);
    expect(older.indexOf(canary)).toBeLessThan(older.length - 48_000);
    const provider = functionModel({ respond: (r) => {
      if (!isSummary(r)) return "done";
      // The script can summarize only data actually delivered, never the fixture's hidden canary.
      const seen = JSON.stringify(r.messages);
      return seen.includes(canary) ? `SUMMARY: retain ${canary}` : "SUMMARY: retain only the delivered head and tail";
    } });
    const open = () => createOmegaAgent({ provider, workspaceRoot: root,
      context: { compaction: { atTokens: 4_000, atMessages: 6, keepRecentMessages: 2 } } });
    for (let retry = 0; retry < 2; retry++) {
      const handle = await open();
      try {
        const result = await handle.run({ task: "Continue without losing constraints.", sessionId });
        expect(result.status).toBe("failed");
        expect(result.context).toMatchObject({ compactions: 0, summarizerCalls: 0,
          refusal: { code: "OMEGA_COMPACTION_REFUSED", reason: "summary_input_limit", summaryCalls: 0 } });
        expect(result.error).toContain("new session");
        expect(result.error).toContain("--compact --offload");
        expect(result.error).not.toContain("adjust the compaction limits");
        expect(provider.calls).toBe(0);
        expect(await history(root, sessionId)).toEqual(before);
        expect(JSON.stringify(await history(root, sessionId))).toContain(canary);
      } finally { await handle.close(); }
    }
  });

  it.each(["empty", "throws"] as const)("finishes the %s pre-run failure budget before a chat can complete, even after reopening", async (mode) => {
    const root = await workspace(); const sessionId = "chat";
    const provider = functionModel({ respond: (r) => {
      if (!isSummary(r)) return "answer " + "detail ".repeat(50);
      if (mode === "throws") throw new Error("scripted summary failure");
      return "";
    } });
    const open = (maxModelCalls = 14) => createOmegaAgent({ provider, workspaceRoot: root, maxModelCalls,
      context: { compaction: { atMessages: 8, keepRecentMessages: 2, maxConsecutiveFailures: 2 } } });
    const first = await open();
    try {
      for (let i = 0; i < 4; i++) expect((await first.run({ task: `Question ${i}: ${"detail ".repeat(50)}`, sessionId })).status).toBe("completed");
      expect(provider.requests.filter(isSummary)).toHaveLength(0);
      const before = await history(root, sessionId);
      const start = provider.calls;
      const result = await first.run({ task: "Next question", sessionId });
      expect(result.status).toBe("failed");
      expect(result.context?.refusal).toMatchObject({ reason: "consecutive_failures", summaryCalls: 2, consecutiveFailures: 2 });
      expect(provider.requests.slice(start)).toHaveLength(2); expect(provider.requests.slice(start).every(isSummary)).toBe(true);
      expect(await history(root, sessionId)).toEqual(before);
    } finally { await first.close(); }
    // A new invocation following a FAILED result is an explicit retry, never a silent completed continuation.
    const second = await open(); const start = provider.calls;
    try {
      const result = await second.run({ task: "Explicit retry after refusal", sessionId });
      expect(result.status).toBe("failed"); expect(result.context?.refusal).toMatchObject({ reason: "consecutive_failures", summaryCalls: 2 });
      expect(provider.requests.slice(start)).toHaveLength(2); expect(provider.requests.slice(start).every(isSummary)).toBe(true);
      expect(await history(root, sessionId)).toHaveLength(8);
    } finally { await second.close(); }
    // If the shared call ledger prevents a second attempt, still do not answer as though compaction succeeded.
    const tight = await open(2); const tightStart = provider.calls;
    try {
      const result = await tight.run({ task: "Retry with a tight shared cap", sessionId });
      expect(result.status).toBe("failed"); expect(result.context?.refusal).toMatchObject({ reason: "summary_unavailable", summaryCalls: 1, consecutiveFailures: 1 });
      expect(provider.requests.slice(tightStart)).toHaveLength(1); expect(provider.requests.slice(tightStart).every(isSummary)).toBe(true);
      expect(await history(root, sessionId)).toHaveLength(8);
    } finally { await tight.close(); }
  });
});
