import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import { LocalSandbox } from "./sandbox.js";
import { createShellSubagentProfile, createSubagentSpawnTool } from "./subagents.js";
import { scriptedModel } from "./testing/scripted-model.js";

// Real process, real signal: a model-spawned child that sleeps must die when the parent run is aborted.
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (cond: () => Promise<boolean> | boolean, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
};

describe("subagent_spawn under an aborted run", () => {
  it("kills the model-spawned child and rejects the run as cancelled within 2 s", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-abort-child-"));
    const pidFile = path.join(root, "child.pid");
    try {
      const profile = createShellSubagentProfile({
        id: "sleeper",
        name: "Sleeper",
        command: process.execPath,
        args: ["-e", `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`]
      });
      const spawn = createSubagentSpawnTool({ profiles: [profile], approval: { mode: "never" } });
      const model = scriptedModel({
        turns: [{ toolCalls: [{ id: "c1", name: "subagent_spawn", arguments: { profileId: "sleeper", task: "sleep" } as never }] }, "never"]
      });
      const controller = new AbortController();
      const started = Date.now();
      const run = runAgent(
        { name: "parent", instructions: "x", model: model.id, tools: [spawn] },
        "go",
        { providers: [model], sandboxFactory: () => new LocalSandbox({ mode: "local", root }), run: { signal: controller.signal } as never }
      );
      const settled = run.then(() => "resolved", (e: Error) => `rejected:${e.message}`);
      expect(await until(async () => readFile(pidFile, "utf8").then((t) => t.length > 0, () => false), 10_000)).toBe(true);
      const pid = Number(await readFile(pidFile, "utf8"));
      expect(alive(pid)).toBe(true);
      const abortedAt = Date.now();
      controller.abort(new Error("operator stop"));
      const outcome = await settled;
      expect(outcome).toMatch(/^rejected:/);
      expect(Date.now() - abortedAt).toBeLessThan(2_000);
      expect(await until(() => !alive(pid), 2_000)).toBe(true);
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
