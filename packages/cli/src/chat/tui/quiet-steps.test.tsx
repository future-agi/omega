import { messageBoxRow } from "./message-box.test-helper.js";
/**
 * The chat with closed steps, through the real App: what is printed, what the keys do, and that /verbose still shows
 * everything. The words and the counting have their own tests in run-status.test.ts.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { noteLocalModelWait } from "../../connect/local-model-wait.js";
import { bindLiveChatSession } from "../session-switch.js";
import { ChatApp } from "./App.js";
import { readTuiExitEpilogue } from "./exit-epilogue.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus, TuiTool } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
const folders: string[] = [];
afterEach(() => {
  cleanup();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const STATUS: TuiStatus = {
  model: "stub-model",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const CTRL_O = "\u000f";
const ESC = "\u001b";
const pause = (ms = 60): Promise<void> => new Promise((done) => setTimeout(done, ms));

function home(preferences?: object): string {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-quiet-"));
  folders.push(folder);
  mkdirSync(path.join(folder, "work"));
  if (preferences !== undefined)
    writeFileSync(path.join(folder, "tui-preferences.json"), JSON.stringify(preferences));
  return folder;
}

interface Chat {
  readonly h: TuiEventHandlers;
  readonly controller: ChatTuiController;
  readonly frame: () => string;
  /** Draws the whole chat once more; the time it took in milliseconds. */
  readonly redraw: () => number;
  readonly type: (text: string) => Promise<void>;
  readonly key: (key: string) => Promise<void>;
  /** One finished step. */
  readonly step: (tool: Partial<TuiTool> & { readonly name: string }) => Promise<void>;
  readonly begin: () => Promise<void>;
  readonly end: (answer?: string) => Promise<void>;
}

async function chat(props: Partial<Parameters<typeof ChatApp>[0]> = {}): Promise<Chat> {
  let handlers: TuiEventHandlers | undefined;
  const controller = createMockTuiController({ schedule: (fn) => fn() });
  const start = controller.start.bind(controller);
  controller.start = async (given) => {
    handlers = given;
    await start(given);
  };
  controller.submit = () => handlers?.onStatus({ busy: true, statusLabel: "thinking" });
  const app = (): React.ReactElement => (
    <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={40} {...props} />
  );
  const view = render(app());
  await pause();
  const h = handlers!;
  let n = 0;
  const key = async (press: string): Promise<void> => {
    view.stdin.write(press);
    await pause();
  };
  return {
    h,
    controller,
    frame: () => view.lastFrame() ?? "",
    redraw: () => {
      const from = performance.now();
      view.rerender(app());
      return performance.now() - from;
    },
    key,
    type: async (text) => {
      await key(text);
      await key("\r");
    },
    step: async (tool) => {
      const id = tool.id ?? `call-${(n += 1)}`;
      h.onTool({ id, name: tool.name, state: "running", detail: tool.detail ?? "" });
      h.onTool({ state: "ok", elapsedMs: 1_000, ...tool, id });
      await pause(5);
    },
    begin: async () => {
      h.onStatus({ busy: true, statusLabel: "thinking" });
      await pause();
    },
    end: async (answer = "Done.") => {
      h.onMessage({ id: "a-final-1-x", role: "assistant", text: answer });
      h.onStreamEnd();
      h.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
      await pause(500);
    },
  };
}

const LINES = Array.from({ length: 200 }, (_, i) => `output line ${i + 1}`).join("\n");
const shell = (command: string, output = LINES): Partial<TuiTool> & { readonly name: string } => ({
  name: "shell",
  detail: command,
  output,
  raw: JSON.stringify({
    exitCode: 0,
    stdout: output,
    evidence: { commandLine: ["bash", "-lc", command] },
  }),
  summary: "exit 0 · output line 1",
});
const edit = (file: string, name = "edit_file"): Partial<TuiTool> & { readonly name: string } => ({
  name,
  detail: file,
  output: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,1 @@\n-a\n+b`,
  summary: "done",
});

// Thousands of steps are drawn here; a busy machine needs more than five seconds for some of it.
vi.setConfig({ testTimeout: 30_000 });

describe("the chat with closed steps", () => {
  it("a command with 200 lines leaves one row and the answer, and its output is one key away", async () => {
    const { begin, step, end, frame, key } = await chat();
    await begin();
    await step(shell("npm test"));
    await end("All tests pass.");
    expect(frame()).toMatch(
      /(?:tests ran, result not seen|npm test ended well)[^\n]*\n\s*(?:✦ )?All tests pass\./iu,
    );
    expect(frame()).toContain("All tests pass.");
    expect(frame()).not.toContain("output line");
    await key(CTRL_O);
    expect(frame()).toContain("Step 1 · ran · 200 lines");
    expect(frame()).toContain("output line 1");
    await key(CTRL_O);
    expect(frame()).not.toContain("Step 1");
    expect(frame()).not.toContain("output line");
    // Esc leads from the one step to all of them.
    await key(CTRL_O);
    await key("\u001b");
    expect(frame()).toMatch(/All steps +1/u);
    expect(frame()).toContain("output line 200");
    await key(CTRL_O);
    expect(frame()).not.toContain("All steps");
  });

  it("100,000 steps take the lines of 5 steps, no more memory than 5,000, and no slower redraw", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const { h, begin, end, frame, redraw } = await chat();
    await begin();
    const long = "a line of output that is not short\n".repeat(100);
    const kinds = [
      { name: "read_file", detail: "src/a.ts", output: long, summary: "100 lines" },
      shell("npm run lint", long),
      edit("src/b.ts"),
      {
        ...shell("npm test", `${long}1 failed`),
        state: "failed" as const,
        summary: "exit 1 · 1 failed",
      },
    ];
    let done = 0;
    const until = async (
      steps: number,
    ): Promise<{ readonly lines: number; readonly heap: number; readonly ms: number }> => {
      for (; done < steps; done += 1) {
        const tool = kinds[done % kinds.length]!;
        h.onTool({ id: `s${done}`, name: tool.name, state: "running", detail: tool.detail ?? "" });
        // A text of its own for every step: nothing is shared that a real chat would not share.
        h.onTool({
          state: "ok",
          elapsedMs: 5,
          ...tool,
          output: `${done} ${tool.output ?? ""}`,
          id: `s${done}`,
        });
        if (done % 1_000 === 0) await pause(1);
      }
      await pause(1_200);
      const times = Array.from({ length: 15 }, redraw).sort((a, b) => a - b);
      collect();
      return {
        lines: frame().split("\n").length,
        heap: process.memoryUsage().heapUsed / 1024 / 1024,
        ms: times[7]!,
      };
    };
    const few = await until(5);
    const many = await until(5_000);
    const most = await until(100_000);
    expect(frame()).toMatch(/✦ .* · (?:\d+m )?\d+s · Esc stops/u);
    // The rows grow to a third of the window and then stay.
    expect(most.lines).toBe(many.lines);
    expect(many.lines - few.lines).toBeLessThanOrEqual(12);
    expect(most.heap - many.heap).toBeLessThan(40);
    expect(most.ms).toBeLessThan(few.ms * 3 + 10);
    await end("All pages are moved.");
    expect(frame()).toMatch(/Changed b\.ts in \S.* · 1 test fails/u);
    expect(frame().split("\n").length).toBeLessThan(few.lines + 12);
  }, 240_000); // 90 s on a quiet machine

  it("the running rows take the place of the working line, the keys and the tips", async () => {
    const { begin, step, frame } = await chat();
    await begin();
    await step(shell("npm run lint"));
    await pause(500);
    expect(frame()).toMatch(/^ +(?:Omega +)?Ran +npm run lint +200 lines/mu);
    expect(frame()).toMatch(/✦ +Waiting for stub-model(?: · \d+s)? · Esc stops/u);
    expect(frame()).not.toMatch(/▌ Working|so far|Nothing needs you/u);
    expect(messageBoxRow(frame())).toMatch(/^▍? ?Write here$/u);
    expect(frame()).not.toMatch(/esc to interrupt|agent working|tip ·/iu);
  });

  it("a silent model, a model that is being loaded and a command are named in the rows", async () => {
    const { h, begin, step, frame, type } = await chat({
      env: { OMEGA_TUI_STALL_NOTICE_MS: "2000" },
    });
    await begin();
    await step(shell("npm test"));
    await pause(2_300);
    expect(frame()).toMatch(/Waiting for stub-model/u);
    const loaded = noteLocalModelWait("stub-model", "the server is loading the model");
    await pause(1_300);
    expect(frame()).toContain("The server is loading the model");
    loaded();
    h.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    h.onStatus({ busy: true, statusLabel: "running /status" });
    await pause(400);
    await pause(800);
    expect(frame()).toMatch(/✦ +Running \/status(?: · \ds)? · Esc stops/u);
    await type("still here");
  });

  it("/verbose draws every step as before, without the running rows and without a closing row", async () => {
    const { begin, step, end, frame, type } = await chat();
    await type("/verbose");
    await begin();
    await step(shell("npm test"));
    await end("All tests pass.");
    expect(frame()).toContain("✓ Shell · npm test");
    expect(frame()).toContain("output line 200");
    expect(frame()).not.toMatch(/npm test ended|tests ran/iu);
    expect(frame()).not.toContain("Esc stops");
  });

  it("/verbose in the middle of a run: steps from then on are printed, and the closing row counts all of them", async () => {
    const { begin, step, end, frame, type } = await chat();
    await begin();
    for (let i = 1; i <= 3; i += 1) await step(shell(`echo quiet${i}`, `quiet output ${i}`));
    await type("/verbose on");
    for (let i = 4; i <= 6; i += 1) await step(shell(`echo open${i}`, `open output ${i}`));
    await type("/verbose off");
    for (let i = 7; i <= 9; i += 1) await step(shell(`echo quiet${i}`, `quiet output ${i}`));
    await end();
    for (const i of [4, 5, 6]) expect(frame()).toContain(`echo open${i}`);
    expect(frame()).not.toContain("echo quiet");
    expect(frame()).toMatch(/Ran 9 commands/u);
  });

  it("the closing row claims no success when something is still open", async () => {
    const { h, begin, step, frame } = await chat();
    await begin();
    await step(edit("src/token.ts"));
    h.onMessage({ id: "a-final-1-x", role: "assistant", text: "Changed.", stillOpen: true });
    h.onStreamEnd();
    h.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    h.onMessage({ id: "verify-caveat-1-x", role: "system", text: "Still open: it is 13 wide, not 12." });
    await pause(500);
    expect(frame()).toMatch(/\n[^✓✗\n]*token\.ts[^✓✗\n]*\n\s*(?:✦ )?Changed\.\n\n +Still open: it is 13 wide, not 12\./u);
  });

  it("Ctrl+O never changes a saved setting; /verbose is saved under its own name", async () => {
    const folder = home({ theme: "dark", newScreenSaid: true });
    const env = { OMEGA_HOME: folder, HOME: folder };
    const file = path.join(folder, "tui-preferences.json");
    const before = readFileSync(file, "utf8");
    const { begin, step, end, key, type } = await chat({
      workspaceRoot: path.join(folder, "work"),
      env,
    });
    await begin();
    await step(shell("npm test"));
    await key(CTRL_O);
    await key(CTRL_O);
    await end();
    expect(readFileSync(file, "utf8")).toBe(before);
    await type("/verbose");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "dark", newScreenSaid: true, stepsOpen: true });
  });

  it("verbose: true of 1.12.1 no longer opens the steps, one line says so once, and the old value stays for the old version", async () => {
    const folder = home({ verbose: true, newScreenSaid: true });
    const props = {
      workspaceRoot: path.join(folder, "work"),
      env: { OMEGA_HOME: folder, HOME: folder },
    };
    const first = await chat(props);
    await first.begin();
    await first.step(shell("seq 1 200"));
    await first.end("There they are.");
    expect(first.frame()).toMatch(/Ran seq 1 200/u);
    expect(first.frame()).not.toContain("output line");
    expect(first.frame()).toContain(
      "Steps are one line now. Ctrl+O opens them, /verbose keeps them all open.",
    );
    expect(JSON.parse(readFileSync(path.join(folder, "tui-preferences.json"), "utf8"))).toEqual({
      verbose: true,
      newScreenSaid: true,
      stepsClosedSaid: true,
    });
    cleanup();
    const second = await chat(props);
    await second.begin();
    await second.step(shell("seq 1 200"));
    await second.end();
    expect(second.frame()).not.toContain("Steps are one line now");
  });

  it("an action that /keymap put on Ctrl+O keeps the key, and the rows name no key but Esc", async () => {
    const { begin, step, frame, key } = await chat({
      keymapStore: { load: () => ({ palette: "ctrl+o" }), save: () => {} },
    });
    await begin();
    await step(shell("npm test"));
    await pause(500);
    expect(frame()).toContain("Esc stops");
    expect(frame()).not.toMatch(/\/steps|Ctrl\+O/u);
    await key(CTRL_O);
    expect(frame()).not.toContain("All steps");
  });

  it("/steps, /steps failed, /steps <number> and /steps <words> open the list there", async () => {
    const { begin, step, end, frame, key, type } = await chat();
    await begin();
    for (let i = 1; i <= 30; i += 1) {
      await step(
        i === 7
          ? {
              ...shell("npm test -- part7", "1 failed"),
              state: "failed",
              summary: "exit 1 · 1 failed",
            }
          : shell(`echo ${i}`, `word${i}`),
      );
    }
    await end();
    await type("/steps failed");
    expect(frame()).toMatch(/Search: failed▏ {2,}1 found/u);
    await key(ESC);
    expect(frame()).toMatch(/All steps +30/u);
    await key(ESC);
    expect(frame()).not.toContain("All steps");
    await type("/steps 12");
    expect(frame()).toMatch(/❯ +12 {2}/u);
    await key(ESC);
    expect(frame()).not.toContain("All steps");
    await type("/steps word25");
    expect(frame()).toMatch(/❯ +25 {2}/u);
  });

  it("a stop is said at the key, and what was written stays", async () => {
    const { begin, step, frame, key, controller, h, type } = await chat();
    controller.interrupt = () => {};
    const ended = (): void => {
      h.onTool({
        id: "m",
        name: "shell",
        state: "failed",
        detail: "npm run migrate",
        output: "Tool was interrupted before it produced a result.",
        elapsedMs: 9_000,
      });
      h.onStreamEnd();
      h.onStatus({ busy: false, statusLabel: "interrupted" });
      h.onMessage({
        id: "interrupt-1",
        role: "system",
        text: "⊘ interrupted — discarded 1 in-flight call",
      });
    };
    await begin();
    await step(edit("src/token.ts"));
    h.onTool({ id: "m", name: "shell", state: "running", detail: "npm run migrate" });
    await key(ESC);
    await key("");
    expect(frame()).toContain("Stopping, waiting for npm run migrate to end");
    ended();
    await pause(500);
    expect(frame()).toContain("Stopped by you");
    expect(frame()).toContain(
      "npm run migrate was cut off after 9s, it may have done a part of its work.",
    );
    expect(frame()).not.toContain("⊘ interrupted");
    await type("what did you do?");
    expect(frame().match(/Stopped by you after \d+s · /gu)).toHaveLength(1);
  });

  it("every command that is typed while Omega works gets its answer", async () => {
    const { begin, type, frame } = await chat();
    await begin();
    for (let i = 0; i < 9; i += 1) await type(`/indicator ${i % 2 === 0 ? "line" : "braille"}`);
    expect(frame().match(/spinner → /gu)).toHaveLength(9);
  });

  it("leaving while the work is stopped says once, below the last screen, what was done", async () => {
    const { begin, step, key, controller, h } = await chat();
    controller.interrupt = () => h.onStatus({ busy: false, statusLabel: "interrupted" });
    await begin();
    await step(edit("src/token.ts"));
    await key(ESC);
    await pause(200);
    const words = readTuiExitEpilogue(controller);
    expect(words).toMatch(/^■ Stopped by you after \d+s · 1 step, changed token\.ts\n/u);
    expect(words).not.toContain("Ctrl+O"); // no key opens anything any more
    expect(readTuiExitEpilogue(controller)).toBe(words); // asked again, it says the same
  });

  it("a stop by Omega itself is no success", async () => {
    const { h, begin, step, frame } = await chat();
    await begin();
    await step(shell("test -f ready.txt"));
    h.onMessage({
      id: "a-final-1-x",
      role: "assistant",
      text: "Not there yet, I look again.",
      ownStop: "no progress",
    });
    h.onStreamEnd();
    h.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() =>
      expect(frame()).toMatch(/ Omega stopped by itself after 1 step in \d+s: no progress/u),
    );
    expect(frame()).not.toContain("✓");
  });

  it("a run that stood still ends in one row below its answer, and nothing says that it is done", async () => {
    const { h, begin, step, frame } = await chat();
    await begin();
    await step(shell("test -f ready.txt"));
    h.onMessage({
      id: "no-progress-1-x",
      role: "system",
      text: "Not finished: the same step came 34 times, reading 1 file.",
    });
    h.onMessage({ id: "a-final-1-x", role: "assistant", text: "I need the key of the door." });
    h.onStreamEnd();
    h.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() =>
      expect(frame()).toMatch(
        /I need the key of the door\.\s+Not finished: the same step came 34 times, reading 1 file\./u,
      ),
    );
    expect(frame()).not.toContain("✓");
    expect(frame().match(/Not finished/gu)).toHaveLength(1);
  });

  it("the reader of the whole chat still has every output", async () => {
    const { begin, step, end, frame, key } = await chat();
    await begin();
    await step(shell("npm test", "the output of the step"));
    await end();
    expect(frame()).not.toContain("the output of the step");
    await key("\u0014");
    await pause(100);
    expect(frame()).toContain("the output of the step");
  });

});
