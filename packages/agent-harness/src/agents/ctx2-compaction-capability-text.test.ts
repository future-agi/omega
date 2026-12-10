import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { createOmegaAgent } from "./index.js";
import type { CreateOmegaAgentOptions } from "./types.js";

// CTX-2: the opt-out reports the K capability text byte for byte; the default states its real triggers.
const K_OFF = "Off unless context.compaction is set; session history is bounded by a hard cap instead. No background model calls.";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const provider: ModelProvider = { id: "solvi-text", supports: ["text"], limits: { inputTokens: { value: 12_000, source: "catalog" } },
  async generate() { return { content: "ok" }; } };

async function compaction(options: Partial<CreateOmegaAgentOptions>) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-ctx2-text-")); roots.push(root);
  const handle = await createOmegaAgent({ workspaceRoot: root, provider, memory: false, env: {}, ...options });
  try { return handle.capabilities.find((c) => c.name === "context compaction"); } finally { await handle.close(); }
}

it("a local compaction:false handle and a default ephemeral handle report the K text", async () => {
  expect(await compaction({ context: { compaction: false } })).toEqual({ name: "context compaction", status: "unavailable", detail: K_OFF });
  expect(await compaction({ persistence: "ephemeral" })).toEqual({ name: "context compaction", status: "unavailable", detail: K_OFF });
});

it("the configured text names the earlier window and helper-input pressure triggers", async () => {
  const detail = (await compaction({}))?.detail ?? "";
  expect(detail).toContain("9600 estimated tokens");
  expect(detail).toMatch(/earlier when the estimated prompt or the older turns near the model window or the summary input bound/);
});
