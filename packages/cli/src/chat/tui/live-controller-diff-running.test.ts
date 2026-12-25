/** `/diff` in the full-screen chat: it says at once that it runs, its card needs no further key, and Esc ends it. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import { applyTuiEvent, initialTuiState, type TuiAppState } from "./state.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

const provider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async () => ({ content: "answer" }),
};

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("/diff in the full-screen chat", () => {
  let dir: string;
  let controller: ChatTuiController;
  let screen: TuiAppState;
  let frames: Partial<TuiStatus>[];
  const said = (): string[] => screen.messages.map((message) => message.text);

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-tui-diff-"));
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    git("init", "-q");
    writeFileSync(path.join(repo, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-qm", "init");
    writeFileSync(path.join(repo, "a.txt"), "one\nZEBRA\n");
    frames = [];
    screen = initialTuiState({ model: "fixture", busy: false, statusLabel: "ready" } as TuiStatus);
    controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: repo },
      args: ["--model", "fixture", "--no-society-auto", "--lean"],
      workspaceRoot: repo,
    });
    await controller.start({
      onMessage: (message) => {
        screen = applyTuiEvent(screen, { type: "message", message });
      },
      onTool: (tool) => {
        screen = applyTuiEvent(screen, { type: "tool", tool });
      },
      onStatus: (status) => {
        frames.push(status);
        screen = applyTuiEvent(screen, { type: "status", status });
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onThinking: () => {},
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    });
    await vi.waitFor(() => expect(screen.status.busy).toBe(false), { timeout: 10_000 });
    frames.length = 0;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await controller.shutdown?.();
    rmSync(dir, { recursive: true, force: true });
  });

  it("says at once that it runs, then shows the change and is ready, with nothing else to wait for", async () => {
    controller.showDiff?.([]);
    expect(screen.status).toMatchObject({ busy: true, statusLabel: "running /diff" });
    await vi.waitFor(() => expect(screen.messages.at(-1)?.tool?.output).toContain("+ZEBRA"), {
      timeout: 10_000,
    });
    expect(screen.toolRun).toEqual([]);
    await vi.waitFor(() =>
      expect(screen.status).toMatchObject({ busy: false, statusLabel: "ready" }),
    );
  });

  it.skipIf(process.platform === "win32")(
    "Esc ends it and the git it started, and says so once",
    async () => {
      const pidFile = path.join(dir, "pid");
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh\ncase " $* " in *" diff "*) echo $$ > '${pidFile}'; exec sleep 60;; esac\nexec '${real}' "$@"\n`,
      );
      chmodSync(path.join(bin, "git"), 0o755);
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);

      const list = vi.fn();
      controller.showDiff?.([], list);
      await vi.waitFor(
        () => expect(existsSync(pidFile) && readFileSync(pidFile, "utf8")).toMatch(/\d\n/u),
        { timeout: 4_000 },
      );
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(isRunning(pid)).toBe(true);

      controller.interrupt();
      expect(screen.status).toMatchObject({ busy: false, statusLabel: "interrupted" });
      await vi.waitFor(() => expect(said()).toContain("⊘ interrupted — stopped /diff."));
      await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(said().filter((text) => text.includes("/diff"))).toHaveLength(1);
      expect(list).not.toHaveBeenCalled();
      expect(frames.some((frame) => frame.settledTurn === true)).toBe(false);
    },
  );
});
