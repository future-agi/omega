/**
 * A line behind `!` that Omega did not run: refused by the sandbox, or declined on its card. The row under the chat
 * and the closing line say so. They used to show a tick and "done".
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunningProcess } from "../process-registry.js";
import { EMPTY_TRAY, advanceTray, trayEntriesFromProcesses, trayView } from "./background-tray.js";
import { formatTurnSettle } from "./live-activity.js";
import { createLiveActivityTracker } from "./live-activity-tracker.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const T0 = 1_700_000_000_000;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-no-result-"));
  writeFileSync(path.join(dir, ".env"), "KEY=1\n");
  writeFileSync(path.join(dir, "keep.txt"), "kept\n");
  vi.stubEnv("OMEGA_HOME", path.join(dir, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(dir, "omega-brain"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const provider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async () => ({ content: "x" }),
};

/** Runs one `!` line in the real controller; every card is declined. */
async function bang(line: string) {
  const frames: Partial<TuiStatus>[] = [];
  const texts: string[] = [];
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: dir },
    args: ["--model", "fixture"],
    workspaceRoot: dir,
  });
  const nothing = (): void => undefined;
  const handlers: TuiEventHandlers = {
    onMessage: (message) => texts.push(message.text),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: (status) => frames.push(status),
    onApproval: (request) => void controller.resolveApproval(request.id, "deny"),
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  await controller.start(handlers);
  frames.length = 0;
  controller.runShell!(line);
  const closing = await vi.waitFor(
    () => {
      const frame = frames.find((status) => status.busy === false);
      expect(frame).toBeDefined();
      return frame!;
    },
    { timeout: 30_000 },
  );
  const row = (await controller.listProcessesAsync!()).find((entry) => entry.label === line);
  controller.stop?.();
  return { label: closing.statusLabel, row, text: texts.join("\n") };
}

describe.skipIf(process.platform === "win32")("a line behind `!` that did not run", () => {
  it("ends as refused when the sandbox refuses it, with its text", async () => {
    const { label, row, text } = await bang("cat .env");
    expect(label).toBe("refused");
    expect(row).toMatchObject({ status: "failed", noResult: "refused" });
    expect(text).toContain("forbids command referencing protected path: .env");
  }, 60_000);

  it("ends as declined when the person says no", async () => {
    const { label, row } = await bang("echo hi && truncate -s 0 keep.txt");
    expect(label).toBe("declined");
    expect(row).toMatchObject({ status: "failed", noResult: "declined" });
  }, 60_000);

  it("a line that ran ends as before, whatever its exit code", async () => {
    const { label, row, text } = await bang("false");
    expect(label).toBe("ready");
    expect(row).toBeUndefined();
    expect(text).toContain("exit 1");
  }, 60_000);

  it("has a row with a cross and the word, not a tick and a time", () => {
    const shell: RunningProcess = {
      id: "qs-1",
      kind: "shell",
      label: "sudo ls",
      status: "running",
      startedAt: new Date(T0).toISOString(),
    };
    const running = advanceTray(EMPTY_TRAY, trayEntriesFromProcesses([shell], T0), T0);
    const refused = { ...shell, status: "failed", noResult: "refused" } as const;
    const ended = advanceTray(running, trayEntriesFromProcesses([refused], T0 + 900), T0 + 900);
    expect(trayView(ended, T0 + 900, 100).rows).toMatchObject([
      { glyph: "✗", tone: "failed", text: "sudo ls", time: "refused" },
    ]);
  });

  it("closes the period as refused at once, and a turn in the same period keeps its summary", () => {
    const tracker = createLiveActivityTracker(T0);
    tracker.status({ busy: true, statusLabel: "running sudo ls" }, T0);
    const alone = tracker.status({ busy: false, statusLabel: "refused" }, T0 + 40);
    expect(alone && formatTurnSettle(alone)).toBe("✗ refused: the command did not run");
    tracker.status({ busy: true, statusLabel: "thinking" }, T0 + 100);
    tracker.delta("An answer.", T0 + 200);
    const withTurn = tracker.status({ busy: false, statusLabel: "declined" }, T0 + 5_100);
    expect(withTurn?.outcome).toBe("done");
  });
});
