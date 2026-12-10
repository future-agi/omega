// Tests-first qualification revision; NOT_RUN at creation. Scripted providers only.
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
async function workspace(size = 600) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dx2-context-"))); dirs.push(root);
  await writeFile(path.join(root, "facts.txt"), `retained-fact:${"x".repeat(size)}`);
  return root;
}

describe("DX2 compaction safety through createOmegaAgent", () => {
  it.each(["empty", "throws", "non-shrinking"] as const)("stops after two %s summaries without a third helper or a later primary call", async (mode) => {
    const root = await workspace(); let turn = 0;
    const provider = functionModel({ respond: (request) => {
      if (isSummary(request)) {
        if (mode === "throws") throw new Error("scripted summary failure");
        return mode === "empty" ? "" : "z".repeat(6_000);
      }
      return { toolCalls: [{ id: `r${turn++}`, name: "file_read", arguments: { path: "facts.txt" } }] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxTurns: 30, maxModelCalls: 40,
      context: { compaction: { atMessages: 6, keepRecentMessages: 2, maxConsecutiveFailures: 2 } } });
    try {
      const result = await handle.run({ task: "Read the facts repeatedly.", sessionId: "failure" });
      expect(result.status).toBe("failed");
      expect(result.context?.refusal).toMatchObject({ code: "OMEGA_COMPACTION_REFUSED", reason: "consecutive_failures", summaryCalls: 2, consecutiveFailures: 2 });
      expect(provider.requests.filter(isSummary)).toHaveLength(2);
      expect(isSummary(provider.requests.at(-1)!)).toBe(true);
      expect(result.context?.compactions).toBe(0);
      expect(result.modelCalls).toBe(provider.calls);
      const saved = JSON.parse(await readFile(sessionPaths(root, "failure").state, "utf8"));
      expect(JSON.stringify(saved.history)).toContain("retained-fact:");
      expect(saved.history.some((m: { pinned?: boolean }) => m.pinned)).toBe(false);
    } finally { await handle.close(); }
  });

  it("counts successful summaries too and refuses the next helper at the hard call cap", async () => {
    const root = await workspace(2_000); let turn = 0;
    const provider = functionModel({ respond: (request) => isSummary(request) ? "Progress: read facts.txt; continue reading."
      : { toolCalls: [{ id: `r${turn++}`, name: "file_read", arguments: { path: "facts.txt" } }] } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxTurns: 30, maxModelCalls: 40,
      context: { compaction: { atMessages: 6, keepRecentMessages: 2, maxSummaryCalls: 1 } } });
    try {
      const result = await handle.run({ task: "Read repeatedly.", sessionId: "call-cap" });
      expect(result.status).toBe("failed");
      expect(result.context).toMatchObject({ compactions: 1, summarizerCalls: 1, refusal: { reason: "summary_call_limit", summaryCalls: 1, consecutiveFailures: 0 } });
      expect(provider.requests.filter(isSummary)).toHaveLength(1);
      const saved = JSON.parse(await readFile(sessionPaths(root, "call-cap").state, "utf8"));
      expect(saved.history.some((m: { pinned?: boolean }) => m.pinned)).toBe(true);
    } finally { await handle.close(); }
  });

  it("allows more than eight healthy summaries under the shared run budget unless an explicit helper cap is set", async () => {
    const root = await workspace(2_000); let turn = 0;
    const provider = functionModel({ respond: (request) => {
      if (isSummary(request)) return "Progress: read facts.txt; continue reading.";
      return turn++ < 36 ? { toolCalls: [{ id: `healthy-${turn}`, name: "file_read", arguments: { path: "facts.txt" } }] } : "done";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxTurns: 50, maxModelCalls: 80,
      context: { compaction: { atMessages: 6, keepRecentMessages: 2 } } });
    try {
      const result = await handle.run({ task: "Read repeatedly, then report.", sessionId: "healthy" });
      expect(result.status).toBe("completed"); expect(result.context?.refusal).toBeUndefined();
      expect(result.context!.compactions).toBeGreaterThan(8);
      expect(result.context!.summarizerCalls).toBe(result.context!.compactions);
      expect(result.modelCalls).toBe(provider.calls); expect(result.modelCalls).toBeLessThanOrEqual(80);
    } finally { await handle.close(); }
  });

  it("keeps the absent-option path free of summaries and offload", async () => {
    const root = await workspace(); const provider = functionModel({ respond: () => "done" });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral" });
    try {
      const result = await handle.run("Answer without tools.");
      expect(result.status).toBe("completed"); expect(result.context).toBeUndefined();
      expect(provider.requests).toHaveLength(1); expect(provider.requests.some(isSummary)).toBe(false);
    } finally { await handle.close(); }
  });

  it.each([0, -1, 1.5, NaN, Infinity, 33])("rejects invalid helper cap %s before provider dispatch", async (maxSummaryCalls) => {
    const provider = functionModel({ respond: () => "not allowed" });
    await expect(createOmegaAgent({ provider, workspaceRoot: "/not-opened-by-this-validation", context: { compaction: { maxSummaryCalls } } })).rejects.toThrow("context.compaction.maxSummaryCalls");
    expect(provider.calls).toBe(0);
  });
});
