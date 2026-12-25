// While a command has not started, or its result is held back, the chat says in plain words what it waits for.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { oldestToolWait, startToolWait, whileToolWaits } from "./tool-wait.js";
import {
  describeLiveActivity,
  fitLiveActivity,
  type LiveActivityInput,
} from "./tui/live-activity.js";

const OBSERVER = Symbol.for("omega.sandbox.spawn-observer");
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("what a tool waits for", () => {
  it("is the oldest wait that has not ended, also when its work failed", async () => {
    expect(oldestToolWait()).toBeUndefined();
    const end = startToolWait("first");
    await expect(
      whileToolWaits("second", async () => {
        expect(oldestToolWait()?.what).toBe("first");
        end();
        expect(oldestToolWait()?.what).toBe("second");
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(oldestToolWait()).toBeUndefined();
  });

  it("is noted until a command has started, and again from its end to its result", async () => {
    const primaryRoot = mkdtempSync(path.join(tmpdir(), "omega-tool-wait-"));
    dirs.push(primaryRoot);
    const seen: (string | undefined)[] = [];
    const look = () => seen.push(oldestToolWait()?.what);
    vi.spyOn(LocalSandbox.prototype, "run").mockImplementation(async (command) => {
      const tell = (
        command as unknown as { [OBSERVER]: (spawn: { pid?: number; exited?: true }) => void }
      )[OBSERVER];
      look();
      tell({ pid: 1 });
      look();
      tell({ exited: true });
      look();
      return { exitCode: 0, stdout: "3\n", stderr: "", timedOut: false } as never;
    });
    const told: unknown[] = [];
    await new ReadRootSandbox({ primaryRoot }).run({
      command: "printf",
      args: ["3"],
      [OBSERVER]: (spawn: unknown) => told.push(spawn),
    } as never);
    look();
    expect(seen).toEqual([
      "not started yet: looking at the protected files in this folder",
      undefined,
      "ended: checking that the protected files in this folder are unchanged",
      undefined,
    ]);
    // Who watched the command before still hears of it.
    expect(told).toEqual([{ pid: 1 }, { exited: true }]);
  });

  it("stands in the activity line after three seconds", () => {
    const now = 1_700_000_000_000;
    const line = (ranMs: number, waitedMs: number): string => {
      const input: LiveActivityInput = {
        now,
        busySince: now - ranMs,
        lastDataAt: now,
        statusLabel: "running",
        labelSince: now,
        answerStreaming: false,
        outputChars: 0,
        tools: [{ id: "1", name: "shell", state: "running", detail: "printf '%s\\n' 3" }],
        oldestToolSince: now - ranMs,
        toolWait: {
          what: "not started yet: looking at the protected files in this folder",
          since: now - waitedMs,
        },
      };
      return fitLiveActivity(describeLiveActivity(input), 120)
        .map((part) => part.text)
        .join("");
    };
    expect(line(3_000, 3_000)).toContain(
      "— not started yet: looking at the protected files in this folder",
    );
    expect(line(2_900, 2_900)).not.toContain("not started yet");
    // A look that takes no time after a long command is not worth a word.
    expect(line(20_000, 200)).not.toContain("not started yet");
  });
});
