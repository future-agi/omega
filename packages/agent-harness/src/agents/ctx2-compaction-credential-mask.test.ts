import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests, secretValueSpellingsOf, type JsonObject, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import type { OmegaAgentContextOptions } from "./types.js";

// Synthetic credential, assembled at runtime; deterministic function models only.
const KEY = ["agents", "synthetic", "c2mask", "credential", "value"].join("-");
const dirs: string[] = [];
beforeEach(() => { resetKnownSecretValuesSourcesForTests(); registerKnownSecretValuesSource(() => [KEY]); });
afterEach(async () => {
  resetKnownSecretValuesSourcesForTests();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
const isSummary = (request: ModelRequest) => request.metadata?.purpose === "omega-agents-compaction";

async function workspace(files: number, pad: number): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-c2mask-"))); dirs.push(dir);
  for (let i = 0; i < files; i++) await writeFile(path.join(dir, `f${i}.txt`), `fact-${i} note ${KEY} ${"x".repeat(pad)}\n`);
  return dir;
}

describe("Agents compaction helper requests carry no known credential", () => {
  it.each<[string, OmegaAgentContextOptions | undefined, number, number]>([
    ["explicit compaction", { compaction: { atMessages: 12, keepRecentMessages: 4 } }, 8, 20],
    ["default local compaction", undefined, 30, 1_200]
  ])("%s masks tool results before the summarizer sees them", async (_label, context, files, pad) => {
    let turn = 0;
    const provider = functionModel({ id: "c2mask-model", limits: { inputTokens: { value: 12_000, source: "catalog" } }, respond: (request) => {
      if (isSummary(request)) return "SUMMARY: facts were read";
      const i = turn++;
      return i < files ? { toolCalls: [call(`r${i}`, "file_read", { path: `f${i}.txt` })] } : "done";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(files, pad), maxModelCalls: files + 8, memory: false,
      ...(context !== undefined ? { context } : {}) });
    try {
      const result = await handle.run("Read the facts and report.");
      expect(["completed", "budget_exhausted"]).toContain(result.status);
      const summaries = provider.requests.filter(isSummary);
      expect(summaries.length).toBeGreaterThan(0);
      const sent = summaries.map((request) => JSON.stringify(request.messages)).join("\n");
      for (const spelling of secretValueSpellingsOf(KEY)) expect(sent).not.toContain(spelling);
      expect(sent).toMatch(/fact-\d+ note \[redacted\]/);
    } finally { await handle.close(); }
  }, 60_000);
});
