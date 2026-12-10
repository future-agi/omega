import { afterEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type CommandSubagentRunner,
  type SubagentRunInput,
  type SubagentRunResult
} from "./index.js";

// A supervisor refusal records the numbers behind it in its metadata: the limit, and the depth or the live count, so a caller can say which flag to change and to what.

const profile = createShellSubagentProfile({ id: "p", name: "P", command: "true", args: [] });
const sandbox = new LocalSandbox(process.cwd());
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function result(input: SubagentRunInput): SubagentRunResult {
  return {
    id: "run_x", profileId: input.profile.id, profileName: input.profile.name, runtime: input.profile.runtime, status: "succeeded",
    command: "true", args: [], cwd: ".", startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:00.000Z", durationMs: 0, exitCode: 0,
    stdout: "", stderr: "", timedOut: false, cancelled: false, timeoutMs: 1000, summary: "ok",
    evidence: { commandLine: ["true"], sandboxMode: "none", taskPreview: "t", stdoutPreview: "", stderrPreview: "", stdoutBytes: 0, stderrBytes: 0 }
  } as unknown as SubagentRunResult;
}

/** A runner whose runs resolve only when `release()` is called. */
function gatedRunner() {
  const waiting: (() => void)[] = [];
  const runner = {
    defaultTimeoutMs: 1000,
    run: (input: SubagentRunInput) => new Promise<SubagentRunResult>((resolve) => { waiting.push(() => resolve(result(input))); })
  } as unknown as CommandSubagentRunner;
  return { runner, release: () => { for (const resolve of waiting.splice(0)) resolve(); } };
}

describe("SubagentSupervisor refusal detail", () => {
  function make(options: { maxDepth?: number; maxConcurrent?: number } = {}) {
    const g = gatedRunner();
    const supervisor = new SubagentSupervisor({ runner: g.runner, ...options });
    cleanups.push(() => { g.release(); supervisor.dispose(); });
    const start = (parent: Record<string, string>) => supervisor.start({ task: "t", profile, sandbox, parent });
    return { start };
  }

  it("a depth refusal records refusalLimit and refusalDepth", async () => {
    const { start } = make({ maxDepth: 2 });
    const d1 = await start({ runId: "root" });
    const d2 = await start({ runId: "root", subagentSessionId: d1.id });
    const d3 = await start({ runId: "root", subagentSessionId: d2.id });
    expect(d3.error).toBe("subagent_depth_limit");
    expect(d3.metadata).toMatchObject({ refusal: "subagent_depth_limit", refusalLimit: 2, refusalDepth: 3 });
    expect(Object.hasOwn(d3.metadata ?? {}, "refusalLive")).toBe(false);
    for (const admitted of [d1, d2]) expect(Object.hasOwn(admitted.metadata ?? {}, "refusalLimit")).toBe(false);
  });

  it("a concurrency refusal records refusalLimit and refusalLive", async () => {
    const { start } = make({ maxConcurrent: 2 });
    await start({ runId: "r" });
    await start({ runId: "r" });
    const refused = await start({ runId: "r" });
    expect(refused.error).toBe("subagent_concurrency_limit");
    expect(refused.metadata).toMatchObject({ refusal: "subagent_concurrency_limit", refusalLimit: 2, refusalLive: 2 });
    expect(Object.hasOwn(refused.metadata ?? {}, "refusalDepth")).toBe(false);
  });
});
