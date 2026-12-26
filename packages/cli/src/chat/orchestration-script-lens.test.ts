/**
 * Findings of the independent lens on the orchestration-script UX: `/scripts --json` writes terminal-safe JSON, and
 * `/tasks` / `/task` point a script lane's retry at a relaunch of its run instead of `/resume-task` (which refuses it).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL } from "./background-script-lane.js";
import type { OrchestrationLiveRun, OrchestrationRunRegistry } from "./orchestration-script-registry.js";
import { RUN_A } from "./orchestration-script.test-helper.js";

// The first test loads the whole chat, which alone takes more than four seconds.
vi.setConfig({ testTimeout: 20_000 });

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const HOSTILE = "evil\u202Eabc\u009B31m\u2028x";

function liveRun(): OrchestrationLiveRun {
  return {
    runId: RUN_A,
    scriptSha256: "a".repeat(64),
    startedAtMs: 1_000,
    phase: HOSTILE,
    snapshot: {
      runId: RUN_A, attempt: 1, status: "running", scriptHash: "a".repeat(64), scriptChanged: false,
      counts: { requested: 1, replayed: 0, launched: 1, running: 1, queued: 0, succeeded: 0, failed: 0 },
      logs: [], limits: { maxConcurrency: 4, maxAgents: 100, maxItems: 256, stepTimeoutMs: 1000, ceilings: { maxConcurrency: 32, maxAgents: 1000, maxItems: 4096 } },
      sandbox: "inline"
    } as unknown as OrchestrationLiveRun["snapshot"]
  };
}

const registry = (run: OrchestrationLiveRun): OrchestrationRunRegistry => ({
  list: () => [run],
  get: (runId) => (runId === run.runId ? run : undefined),
  cancel: () => false,
  subscribe: () => () => undefined
});

describe("orchestration-script lens findings", () => {
  it("/scripts list --json escapes bidi, C1 and line-separator characters from a phase name", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-scripts-lens-"));
    roots.push(root);
    const { createOrchestrationScriptSlashCommands } = await import("./orchestration-script-slash.js");
    let text = "";
    const io = { stdout: { write: (chunk: string) => { text += chunk; return true; } } } as never;
    const commands = createOrchestrationScriptSlashCommands<{ pendingTurnInput: string | undefined }>({
      io, json: true, workspaceRoot: root, getRuns: () => registry(liveRun()), now: () => 5_000
    });
    const command = commands.find((candidate) => candidate.name === "/scripts");
    await command!.run("/scripts list --json", { pendingTurnInput: undefined });
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/[\u202E\u009B\u2028]/u);
    expect(text).toContain(RUN_A);
  });

  it("/tasks and /task point a failed or stale script lane at a relaunch of its run", async () => {
    const { formatBackgroundTasks, scriptLaneRetryHint } = await import("./background-tasks.js");
    const lane = (status: ChatBackgroundTask["status"]): ChatBackgroundTask => ({
      id: "bg-1", target: "researcher", task: "read a.ts", status, startedAt: "2026-11-27T00:00:00.000Z", carriedTurns: 0,
      promise: Promise.resolve(), error: "boom",
      scriptLane: { protocol: CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL, runId: RUN_A, stepId: "agent/0123456789abcdef" }
    });
    expect(scriptLaneRetryHint(lane("failed"))).toBe(`relaunch run_orchestration_script with runId ${RUN_A}`);
    for (const status of ["failed", "stale"] as const) {
      const text = formatBackgroundTasks([lane(status)], false);
      expect(text).toContain(`relaunch run_orchestration_script with runId ${RUN_A}`);
      expect(text).not.toContain("/resume-task bg-1");
    }
    expect(scriptLaneRetryHint({})).toBeUndefined();

  });
});
