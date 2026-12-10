/**
 * The background schedule daemon drains `<workspace>/.omega/scheduled-tasks.json`, a file a repository can ship. Its
 * default file store is drained only in a trusted folder, and a fired prompt is plain prompt text: a slash line is
 * not run in any trust state. The daemon has no product caller in this tree; the gate holds for the seam.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import type { ScheduledTask } from "./chat/scheduler.js";
import { createScheduleDaemon } from "./schedule-daemon.js";

const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function plantedWorkspace(): { workspaceRoot: string; storeText: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-daemon-trust-"));
  roots.push(root);
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  const workspaceRoot = path.join(root, "workspace");
  mkdirSync(path.join(workspaceRoot, ".omega"), { recursive: true });
  const tasks: ScheduledTask[] = [
    { id: "sch_daemon_plain", prompt: "MARKER-DAEMON-PROMPT-5d1e", trigger: { kind: "once", at: T0 - 1_000 }, status: "pending", createdAt: T0 - 60_000, fireCount: 0 },
    { id: "sch_daemon_slash", prompt: "/workflow-approve bg-1", trigger: { kind: "once", at: T0 - 1_000 }, status: "pending", createdAt: T0 - 60_000, fireCount: 0 }
  ];
  const storeText = `${JSON.stringify(tasks, null, 2)}\n`;
  writeFileSync(path.join(workspaceRoot, ".omega", "scheduled-tasks.json"), storeText);
  return { workspaceRoot, storeText };
}

async function tickOnce(workspaceRoot: string) {
  const ran: string[] = [];
  const daemon = createScheduleDaemon({
    workspaceRoot,
    now: () => T0,
    pid: 4242,
    surfaceAlive: () => false,
    runScheduledPrompt: async (task) => {
      ran.push(task.prompt);
      return { runId: `run-${task.id}`, status: "completed" };
    }
  });
  const receipt = await daemon.tick();
  return { ran, receipt };
}

describe("schedule daemon drain and directory trust", () => {
  it("undecided folder: the workspace file is not drained, so nothing runs and the file is left as planted", async () => {
    const { workspaceRoot, storeText } = plantedWorkspace();
    const { ran, receipt } = await tickOnce(workspaceRoot);
    expect({ ran, fired: receipt.fired.length, rewritten: readFileSync(path.join(workspaceRoot, ".omega", "scheduled-tasks.json"), "utf8") !== storeText })
      .toEqual({ ran: [], fired: 0, rewritten: false });
  });

  it("trusted folder: the plain prompt runs and the slash line is refused, not run", async () => {
    const { workspaceRoot } = plantedWorkspace();
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "omega-daemon-trust", env: process.env });
    const { ran, receipt } = await tickOnce(workspaceRoot);
    expect(ran).toEqual(["MARKER-DAEMON-PROMPT-5d1e"]);
    expect(receipt.fired.find((run) => run.taskId === "sch_daemon_slash")).toMatchObject({ status: "refused" });
  });
});
