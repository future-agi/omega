import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { compactionOption, resolveContextOptions } from "./context.js";
import { createOmegaAgent } from "./index.js";

// CTX-2: a compaction switch the host did not set as an own data value fails closed (off) rather than open.
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

function closedCases(): [string, object][] {
  let invoked = 0;
  const throwing = Object.defineProperty({}, "compaction", { get() { invoked++; throw Error("getter invoked"); } });
  const accessorFalse = Object.defineProperty({}, "compaction", { get() { invoked++; return false; } });
  const accessorTrue = Object.defineProperty({}, "compaction", { get() { invoked++; return true; } });
  const cases: [string, object][] = [["inherited false", Object.create({ compaction: false })], ["inherited true", Object.create({ compaction: true })],
    ["throwing accessor", throwing], ["accessor false", accessorFalse], ["accessor true", accessorTrue]];
  afterEach(() => { expect(invoked).toBe(0); });
  return cases;
}

it.each(closedCases())("%s resolves to no local compaction policy without invoking an accessor", (_name, context) => {
  expect(compactionOption(context)).toBe(false);
  const resolved = resolveContextOptions(context, 400, true);
  expect(resolved.compaction).toBeUndefined();
  expect(resolved.explicitCompaction).toBeUndefined();
});

it("an absent switch keeps the documented local default and an own data false turns it off", () => {
  expect(resolveContextOptions({}, 400, true).compaction).toBeTypeOf("function");
  expect(resolveContextOptions(undefined, 400, true).compaction).toBeTypeOf("function");
  expect(resolveContextOptions({ compaction: false }, 400, true).compaction).toBeUndefined();
});

it("a local agent created with an inherited or accessor opt-out reports compaction unavailable", async () => {
  const provider: ModelProvider = { id: "solvi-closed", supports: ["text"], limits: { inputTokens: { value: 12_000, source: "catalog" } },
    async generate() { return { content: "ok" }; } };
  const accessor = Object.defineProperty({}, "compaction", { get() { throw Error("getter invoked"); } });
  for (const context of [Object.create({ compaction: false }), accessor]) {
    const root = await mkdtemp(path.join(tmpdir(), "omega-ctx2-closed-")); roots.push(root);
    const handle = await createOmegaAgent({ workspaceRoot: root, provider, context, memory: false, env: {} });
    try { expect(handle.capabilities.find((c) => c.name === "context compaction")?.status).toBe("unavailable"); }
    finally { await handle.close(); }
  }
});
