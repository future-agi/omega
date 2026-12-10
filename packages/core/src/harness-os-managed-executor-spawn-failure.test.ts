// A step whose command cannot even be started (missing binary, a cwd the model invented) is a FAILED STEP the
// host can commit and report, not an exception that escapes the executor and leaves the task uncommittable.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createCommandPlanExecutor } from "./harness-os/managed/executor.js";
import type { ManagedAgentSandboxPort, ManagedTaskExecutionContext, TaskStepResult } from "./harness-os/managed/types.js";
import { createLocalSandboxProvider } from "./harness-os/sandbox/local-provider.js";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function drive(steps: unknown[]) {
  const base = mkdtempSync(path.join(tmpdir(), "omega-spawn-fail-"));
  dirs.push(base);
  const real = createLocalSandboxProvider({ baseDir: base });
  const workspace = await real.createWorkspace({ label: "w" });
  const committed: TaskStepResult[] = [];
  let memory = 0;
  const ctx = {
    task: { id: "t", input: { kind: "command-plan", steps }, cursor: 0, stepResults: [] },
    spec: { purpose: "p", allowedTools: [], sandboxPolicy: { kind: "local" } },
    workspace,
    sandbox: real as unknown as ManagedAgentSandboxPort,
    artifacts: undefined,
    appendMemory: () => ({ id: `m${(memory += 1)}` }) as never,
    recallMemory: async () => ({ items: [], dropped: [] }),
    verify: async () => { throw new Error("unused"); },
    requestApproval: async () => ({ status: "approved" as const }),
    commitStep: async (r: TaskStepResult) => { committed.push(r); }
  } as unknown as ManagedTaskExecutionContext;
  const outcome = await createCommandPlanExecutor().executeTask(ctx);
  return { outcome, committed };
}

describe.skipIf(process.platform === "win32")("command-plan executor: a step that cannot start", () => {
  it("a missing binary fails that step, commits it, and stops the plan there", async () => {
    const { outcome, committed } = await drive([
      { command: process.execPath, args: ["-e", "0"] },
      { command: "omega-no-such-binary-xyz", args: [] },
      { command: process.execPath, args: ["-e", "0"] }
    ]);
    expect(outcome.kind).toBe("failed");
    expect(committed.map((s) => [s.index, s.status])).toEqual([[0, "passed"], [1, "failed"]]);
    expect(committed[1]!.failureReason).toMatch(/could not be started/);
    expect(committed[1]!.exitCode).not.toBe(0);
  });

  it("a cwd that does not exist fails the step the same way", async () => {
    const { outcome, committed } = await drive([{ command: process.execPath, args: ["-e", "0"], cwd: "no/such/dir" }]);
    expect(outcome.kind).toBe("failed");
    expect(committed[0]).toMatchObject({ index: 0, status: "failed" });
  });
});
