import { afterEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type CommandSubagentRunner,
  type SubagentRunInput,
  type SubagentRunResult
} from "./index.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Gate {
  readonly input: SubagentRunInput;
  finish(status?: SubagentRunResult["status"]): void;
  fail(): void;
}

function gatedRunner(): { runner: CommandSubagentRunner; gates: Gate[]; calls(): number } {
  const gates: Gate[] = [];
  const runner = {
    defaultTimeoutMs: 60_000,
    run(input: SubagentRunInput): Promise<SubagentRunResult> {
      return new Promise<SubagentRunResult>((resolve, reject) => {
        const result = (status: SubagentRunResult["status"]): SubagentRunResult => {
          const now = new Date().toISOString();
          return {
            id: `run_${gates.length}`,
            profileId: input.profile.id,
            profileName: input.profile.name,
            runtime: input.profile.runtime,
            status,
            command: input.profile.command,
            args: [],
            cwd: ".",
            startedAt: now,
            endedAt: now,
            durationMs: 1,
            exitCode: status === "succeeded" ? 0 : 1,
            stdout: "",
            stderr: "",
            timedOut: false,
            cancelled: status === "cancelled",
            evidence: { commandLine: [], sandboxMode: "local", taskPreview: "", stdoutPreview: "", stderrPreview: "", stdoutBytes: 0, stderrBytes: 0 }
          } as unknown as SubagentRunResult;
        };
        input.signal?.addEventListener("abort", () => resolve(result("cancelled")));
        gates.push({ input, finish: (status = "succeeded") => resolve(result(status)), fail: () => reject(new Error("runner crashed")) });
      });
    }
  } as unknown as CommandSubagentRunner;
  return { runner, gates, calls: () => gates.length };
}

const profile = createShellSubagentProfile({ id: "w", name: "W", command: "true" });
const sandbox = new LocalSandbox({ mode: "local", root: "." } as never);

function make(options: { maxDepth?: number; maxConcurrent?: number } = {}) {
  const gated = gatedRunner();
  const supervisor = new SubagentSupervisor({ runner: gated.runner, ...options });
  cleanups.push(() => supervisor.dispose());
  const start = (parent?: Record<string, string>) =>
    supervisor.start({ task: "t", profile, sandbox, ...(parent !== undefined ? { parent } : {}) });
  return { supervisor, start, ...gated };
}

describe("subagent supervisor caps", () => {
  it("refuses a spawn at depth 4 with a typed result and leaves the parent session running", async () => {
    const { supervisor, start, calls, gates } = make();
    const d1 = await start({ runId: "root" });
    const d2 = await start({ runId: "root", subagentSessionId: d1.id });
    const d3 = await start({ runId: "root", subagentSessionId: d2.id });
    const d4 = await start({ runId: "root", subagentSessionId: d3.id });
    expect(d4.status).toBe("failed");
    expect(d4.error).toBe("subagent_depth_limit");
    expect(d4.metadata).toMatchObject({ refusal: "subagent_depth_limit" });
    expect(JSON.stringify(d4)).not.toMatch(/OMEGA_SUBAGENT_DEPTH/);
    expect(calls()).toBe(3);
    expect((await supervisor.get(d3.id))?.status).toBe("running");
    for (const gate of gates) gate.finish();
    await supervisor.wait(d1.id);
  });

  it("refuses the 21st concurrent spawn and accepts it after one finishes", async () => {
    const { supervisor, start, calls, gates } = make();
    const started = [];
    for (let i = 0; i < 20; i += 1) started.push(await start({ runId: "root" }));
    const refused = await start({ runId: "root" });
    expect(refused.status).toBe("failed");
    expect(refused.error).toBe("subagent_concurrency_limit");
    expect(calls()).toBe(20);
    gates[0]!.finish();
    await supervisor.wait(started[0]!.id);
    const again = await start({ runId: "root" });
    expect(again.status).toBe("running");
    expect(calls()).toBe(21);
    for (const gate of gates) gate.finish();
  });

  it("counts concurrency per root run", async () => {
    const { start, gates } = make({ maxConcurrent: 1 });
    await start({ runId: "a" });
    expect((await start({ runId: "b" })).status).toBe("running");
    expect((await start({ runId: "a" })).error).toBe("subagent_concurrency_limit");
    for (const gate of gates) gate.finish();
  });

  it("releases the slot when a session is cancelled", async () => {
    const { supervisor, start } = make({ maxConcurrent: 1 });
    const first = await start({ runId: "r" });
    expect((await start({ runId: "r" })).error).toBe("subagent_concurrency_limit");
    await supervisor.cancel(first.id);
    await supervisor.wait(first.id);
    expect((await start({ runId: "r" })).status).toBe("running");
  });

  it("releases the slot when the runner fails", async () => {
    const { supervisor, start, gates } = make({ maxConcurrent: 1 });
    const first = await start({ runId: "r" });
    gates[0]!.fail();
    expect((await supervisor.wait(first.id)).status).toBe("failed");
    expect((await start({ runId: "r" })).status).toBe("running");
  });

  it("releases the slot when the session finishes failed", async () => {
    const { supervisor, start, gates } = make({ maxConcurrent: 1 });
    const first = await start({ runId: "r" });
    gates[0]!.finish("failed");
    await supervisor.wait(first.id);
    expect((await start({ runId: "r" })).status).toBe("running");
  });

  it("admits concurrent starts up to the cap and no further", async () => {
    const { start } = make({ maxConcurrent: 2 });
    const records = await Promise.all([start({ runId: "r" }), start({ runId: "r" }), start({ runId: "r" })]);
    expect(records.filter((r) => r.status === "running")).toHaveLength(2);
    expect(records.filter((r) => r.error === "subagent_concurrency_limit")).toHaveLength(1);
  });

  it("honours explicit higher limits", async () => {
    const { start, calls } = make({ maxDepth: 5, maxConcurrent: 25 });
    let parent: Record<string, string> = { runId: "r" };
    for (let i = 0; i < 5; i += 1) {
      const record = await start(parent);
      expect(record.status).toBe("running");
      parent = { runId: "r", subagentSessionId: record.id };
    }
    expect((await start(parent)).error).toBe("subagent_depth_limit");
    for (let i = 0; i < 20; i += 1) await start({ runId: "other" });
    expect(calls()).toBe(25);
  });

  it("turns a cap off with Infinity", async () => {
    const { start, calls } = make({ maxDepth: Infinity, maxConcurrent: Infinity });
    let parent: Record<string, string> = { runId: "r" };
    for (let i = 0; i < 30; i += 1) {
      const record = await start(parent);
      expect(record.status).toBe("running");
      parent = { runId: "r", subagentSessionId: record.id };
    }
    expect(calls()).toBe(30);
  });

  it("throws a value-free TypeError for an invalid cap", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, "3", null]) {
      for (const key of ["maxDepth", "maxConcurrent"] as const) {
        let error: unknown;
        try {
          new SubagentSupervisor({ [key]: bad } as never);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(TypeError);
        expect((error as Error).message).toContain(key);
        expect((error as Error).message).not.toContain(String(bad === null ? "\u0000" : bad) + "\u0000");
      }
    }
  });

  it("does not read a cap from Object.prototype", async () => {
    Object.defineProperty(Object.prototype, "maxConcurrent", { value: 1, configurable: true });
    try {
      const { start } = make();
      await start({ runId: "r" });
      expect((await start({ runId: "r" })).status).toBe("running");
    } finally {
      delete (Object.prototype as Record<string, unknown>).maxConcurrent;
    }
  });
});
