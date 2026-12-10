import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { createOmegaAgent } from "./index.js";
import { resolveContextOptions } from "./context.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const provider: ModelProvider = { id: "solvi-wide", supports: ["text"], limits: { inputTokens: { value: 200_000, source: "catalog" } }, async generate() { return { content: "ok" }; } };

it("keeps the K 24000-token trigger for an explicit opt-in without atTokens; the local default sizes to the window", async () => {
  for (const [context, target] of [[{ compaction: true }, 24_000], [{ compaction: {} }, 24_000], [{ compaction: { keepRecentMessages: 6 } }, 24_000], [{ compaction: { atTokens: 50_000 } }, 50_000], [undefined, 160_000]] as const) {
    const root = await mkdtemp(path.join(tmpdir(), "omega-ctx2-attokens-")); roots.push(root);
    const handle = await createOmegaAgent({ workspaceRoot: root, provider, memory: false, ...(context ? { context } : {}) });
    try {
      expect(handle.capabilities.find(c => c.name === "context compaction")?.detail).toContain(`at ${target} estimated tokens`);
    } finally { await handle.close(); }
  }
  expect(resolveContextOptions({ compaction: true }, 400).compaction!(provider).atTokens).toBe(24_000);
  expect(resolveContextOptions(undefined, 400, true).compaction!(provider).atTokens).toBe(160_000);
});
