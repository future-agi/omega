// Tests-first qualification revision; NOT_RUN at creation. Scripted providers only.
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { estimateContextTokens, type ModelProvider, type ModelRequest } from "@omega/core";
import { createOmegaAgent } from "./index.js";
import { sessionPaths } from "./session-store.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
const isSummary = (r: ModelRequest) => r.metadata?.purpose === "omega-agents-compaction";

describe("DX2 default compaction starts within the complete-input bound", () => {
  it.each([1_048_576, 12_000])("keeps ordinary named chat sessions progressing at declared window %s", async (window) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "dx2-default-compaction-"))); dirs.push(root);
    const requests: ModelRequest[] = []; let primary = 0; let firstSummaryAt: number | undefined;
    const summary = "PROGRESS: preserve the task constraints. " + "s".repeat(4_900);
    const provider: ModelProvider = { id: "dx2-scripted-chat", supports: ["text"],
      limits: { inputTokens: { value: window, source: "catalog" } },
      async generate(r) {
        requests.push(r);
        if (isSummary(r)) {
          firstSummaryAt ??= primary;
          expect(estimateContextTokens(r.messages) + r.maxOutputTokens!).toBeLessThanOrEqual(window);
          const input = String(r.messages.at(-1)!.content);
          const older = input.split("OLDER TURNS (replaced by your summary):\n")[1]!;
          expect(older).toBeDefined(); expect(older.length).toBeLessThanOrEqual(64_000);
          // After the first adoption, the next complete span must include the merge base.
          if (requests.filter(isSummary).length > 1) expect(older).toContain(summary);
          return { content: summary };
        }
        primary++;
        return { content: "a".repeat(1_000) };
      } };
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, instructions: "", context: { compaction: true } });
    let adopted = 0;
    try {
      for (let i = 0; i < 120; i++) {
        const result = await handle.run({ task: "u".repeat(1_000), sessionId: "ordinary" });
        expect(result.status, `chat continuation ${i}`).toBe("completed");
        expect(result.context?.refusal).toBeUndefined();
        adopted += result.context?.compactions ?? 0;
        expect(result.session?.messages).toBeLessThan(400);
      }
      expect(primary).toBe(120);
      expect(adopted).toBeGreaterThanOrEqual(2);
      expect(firstSummaryAt).toBeLessThan(48);
      expect(requests.filter(isSummary)).toHaveLength(adopted);
      const saved = JSON.parse(await readFile(sessionPaths(root, "ordinary").state, "utf8"));
      expect(saved.history.some((m: { pinned?: boolean; content: string }) => m.pinned && m.content.includes(summary))).toBe(true);
      expect(saved.history.length).toBeLessThan(400);
    } finally { await handle.close(); }
  }, 60_000);
});
