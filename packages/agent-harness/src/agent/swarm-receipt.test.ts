import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTaskInput } from "./contract.js";
import { runAttempts, type AttemptContext, type AttemptFactory, type AttemptsEvent } from "./run-attempts.js";

const dirs: string[] = [];
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-receipt-"));
  dirs.push(dir);
  writeFileSync(join(dir, "draft"), "original");
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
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

describe("runAttempts swarm receipt", () => {
  it("labels the losing side of a same-window tie apart from copies stopped by promotion", async () => {
    vi.spyOn(performance, "now").mockReturnValue(10000);
    const pending: (() => void)[] = [];
    const result = await runAttempts(agents(({ index }, input) => { writeFileSync(join(input.workdir!, "draft"), String(index)); }),
      task(workspace()), { ...limits, swarm: true, critic: async (_goal, changes) => {
        const index = Number(changes.find((c) => c.path === "draft")!.after);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          pending[index] = () => { clearTimeout(timer); resolve(); };
          if (pending[0] && pending[1]) { pending[1](); pending[0](); }
        });
        return { pass: true, failures: [] };
      } });
    expect(result.attempts.swarm).toMatchObject({ promotedIndex: 0, stoppedByPromotion: 0 });
    expect(result.attempts.swarm?.perAttempt.map((a) => a.status)).toEqual(["passed-critic", "tie-lost"]);
    expect(result.attempts.swarm?.perAttempt.map((a) => a.stoppedByPromotion)).toEqual([false, false]);
  });

  it.each([
    ["size_limit", "attempts.critic_size_limit", (dir: string) => writeFileSync(join(dir, "large.bin"), Buffer.alloc(8 * 1024 * 1024 + 1))],
    ["entry_limit", "attempts.critic_entry_limit", (dir: string) => {
      mkdirSync(join(dir, "many"));
      for (let i = 0; i < 8200; i++) writeFileSync(join(dir, "many", `f${i}`), "");
    }]
  ] as const)("records a critic disabled by the %s of an unchanged tree", async (reason, kind, fill) => {
    const dir = workspace();
    fill(dir);
    const events: AttemptsEvent[] = [];
    let calls = 0;
    const result = await runAttempts(agents((_ctx, input) => { writeFileSync(join(input.workdir!, "draft"), "ready"); }),
      task(dir), { ...limits, budgetMs: 20_000, swarm: true, onEvent: (event) => events.push(event),
        critic: async () => { calls++; return { pass: true, failures: [] }; } });
    expect(calls).toBe(0);
    expect(events).toContainEqual({ kind, count: 2 });
    expect(result.attempts.swarm?.perAttempt.map((a) => a.criticDisabled)).toEqual([reason, reason]);
  }, 60_000);
});
