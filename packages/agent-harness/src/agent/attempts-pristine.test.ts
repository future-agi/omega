import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTaskInput } from "./contract.js";
import { runAttempts, type AttemptContext, type AttemptFactory, type SwarmChange } from "./run-attempts.js";

const dirs: string[] = [];
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "attempts-pristine-"));
  dirs.push(dir);
  writeFileSync(join(dir, "draft"), "original");
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const task = (workdir: string) => ({ taskId: "draft", goal: "Revise the draft", workdir });
const limits = { attempts: 2, budgetUsd: 1, budgetMs: 4000, graderPaths: [],
  priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } };

function agents(step: (ctx: AttemptContext, input: AgentTaskInput) => void | Promise<void>): AttemptFactory {
  return (ctx) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    await step(ctx, input);
    return { taskId: input.taskId, status: ctx.signal.aborted ? "canceled" : "completed", output: `copy ${ctx.index}`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

function tryWrite(path: string, text: string): boolean {
  try { writeFileSync(path, text); return true; } catch { return false; }
}

describe("runAttempts pristine snapshot", () => {
  // Root bypasses file modes, so the read-only snapshot is observable only as an ordinary user.
  it.skipIf(process.getuid?.() === 0)("keeps the pristine snapshot read-only to the copies and removes it after the run", async () => {
    const dir = workspace();
    const writes: boolean[] = [];
    const scratch: string[] = [];
    const seen: SwarmChange[][] = [];
    const result = await runAttempts(agents((ctx, input) => {
      scratch.push(dirname(input.workdir!));
      if (ctx.index !== 0) return;
      const pristine = join(input.workdir!, "..", "pristine");
      writes.push(tryWrite(join(pristine, "draft"), "tampered"), tryWrite(join(pristine, "added"), "planted"));
      writeFileSync(join(input.workdir!, "draft"), "ready");
    }), task(dir), { ...limits, swarm: true, critic: async (_goal, changes) => {
      seen.push([...changes]);
      return { pass: changes.some((c) => c.after === "ready"), failures: [] };
    } });
    expect(writes).toEqual([false, false]);
    expect(seen.flat()).toContainEqual({ path: "draft", before: "original", after: "ready" });
    expect(result.attempts.swarm?.promotedIndex).toBe(0);
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("ready");
    expect(existsSync(join(dir, "added"))).toBe(false);
    expect(scratch.length).toBeGreaterThan(0);
    for (const root of scratch) expect(existsSync(root)).toBe(false);
  });
});
