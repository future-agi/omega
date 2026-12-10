import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { MemoryScopeStore, resolveMemoryOptions } from "./memory.js";
import { readOmegaAgentSession } from "./session-read.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("automatic recall session admission", () => {
  it("refuses an oversized recalled task before a provider call or approved file write", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-recall-admission-"))); dirs.push(root);
    const memory = resolveMemoryOptions({ scope: "default", auto: true })!;
    const store = await MemoryScopeStore.open(root, memory, "seed");
    // The 2000-character recall cap is not a byte cap. Three distinct matching notes
    // exceed the supported 4096-byte session minimum even with a short original task.
    for (const character of ["界", "語", "文"]) {
      await store.rememberNote(`violet widgets ${character.repeat(650)}`, [], "seed", undefined, undefined, true);
    }
    const provider = scriptedModel({ turns: [
      { toolCalls: [{ id: "write", name: "file_write", arguments: { path: "result.txt", content: "x" } }] }, "done"
    ] });
    const approval = vi.fn(() => true);
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxSessionBytes: 4096, approval });
    try {
      await expect(handle.run({ task: "Write violet widgets.", sessionId: "small" })).rejects.toMatchObject({ code: "limit", message: expect.stringContaining("maxSessionBytes 4096") });
      expect(provider.requests).toHaveLength(0);
      expect(approval).not.toHaveBeenCalled();
      await expect(readFile(path.join(root, "result.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await readOmegaAgentSession(root, "small"))?.execution).not.toBe("interrupted");
    } finally { await handle.close(); }
  });
});
