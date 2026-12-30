import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * The live activity line, the settled summary and the background tray, in the real App painted into
 * a headless terminal: what a person sees while the model thinks, streams, stalls, retries, fails
 * and works in the background, and that nothing repaints while the session is idle.
 *
 * Ink paints no repainting region at all when it believes it runs in CI (`is-in-ci`, read once at
 * import); pin it off for this file before Ink loads.
 */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { render as inkRender } from "ink";
import { Terminal } from "@xterm/headless";
import { noteLocalModelWait } from "../../connect/local-model-wait.js";
import { ChatApp } from "./App.js";
import { formatTurnRetryStatus } from "./turn-retry.js";
import type { RunningProcess } from "../process-registry.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

class TerminalStdout extends EventEmitter {
  readonly isTTY = true;
  written = "";
  constructor(
    readonly columns: number,
    readonly rows: number,
    private readonly terminal: Terminal,
  ) {
    super();
  }
  write = (chunk: string): boolean => {
    this.written += chunk;
    this.terminal.write(chunk);
    return true;
  };
}

class QuietStdin extends EventEmitter {
  readonly isTTY = true;
  setRawMode(): void {}
  setEncoding(): void {}
  read(): null {
    return null;
  }
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
}

const STATUS: TuiStatus = {
  model: "sim-model",
  branch: "main",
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

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function viewport(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  return Array.from(
    { length: terminal.rows },
    (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? "",
  ).join("\n");
}

interface Harness {
  readonly terminal: Terminal;
  readonly stdout: TerminalStdout;
  readonly h: () => TuiEventHandlers;
  readonly processes: RunningProcess[];
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function mount(
  options: {
    readonly columns?: number;
    readonly rows?: number;
    readonly env?: NodeJS.ProcessEnv;
    /** A folder with a saved `/verbose` choice, as a real launch reads it. */
    readonly verboseHome?: string;
    /** The view without `/verbose`: rows of its own say what runs. */
    readonly quiet?: boolean;
  } = {},
): Promise<Harness> {
  const columns = options.columns ?? 100;
  const rows = options.rows ?? 30;
  const terminal = new Terminal({
    cols: columns,
    rows,
    scrollback: 2000,
    allowProposedApi: true,
    convertEol: true,
  });
  const stdout = new TerminalStdout(columns, rows, terminal);
  const processes: RunningProcess[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(h) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {
      handlers = undefined;
    },
    submit() {},
    interrupt() {},
    resolveApproval() {},
    listProcesses: () => processes,
  };
  const instance = inkRender(
    <ChatApp
      stepsOpen={options.quiet !== true}
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      env={{
        ...options.env,
        ...(options.verboseHome !== undefined ? { OMEGA_HOME: options.verboseHome } : {}),
      }}
      {...(options.verboseHome !== undefined ? { workspaceRoot: options.verboseHome } : {})}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new QuietStdin() as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
    terminal.dispose();
  });
  await vi.waitFor(() => expect(viewport(terminal)).toContain("What should we do?"));
  return { terminal, stdout, h: () => handlers!, processes };
}

describe("the live activity line in the App", () => {
  it("stays on screen for the whole turn: thinking with its summary, tools, then writing", async () => {
    const app = await mount();
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toMatch(/thinking\s+\d+s · esc to interrupt/),
    );
    app.h().onThinking({ text: "**Reading the config loader**", streaming: true });
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toContain("thinking · Reading the config loader"),
    );
    expect(viewport(app.terminal)).toMatch(/thinking…\n *\*\*Reading the config loader\*\*/u); // the whole thought
    app.h().onTool({ id: "t1", name: "read_file", state: "running", detail: "src/config.ts" });
    app.h().onTool({ id: "t2", name: "read_file", state: "running", detail: "src/env.ts" });
    await vi.waitFor(() => expect(viewport(app.terminal)).toContain("reading 2 files"));
    app.h().onTool({ id: "t1", name: "read_file", state: "ok", detail: "src/config.ts" });
    app.h().onTool({ id: "t2", name: "read_file", state: "ok", detail: "src/env.ts" });
    app.h().onThinking({ text: "**Reading the config loader**", streaming: false });
    app.h().onStreamDelta("The loader reads three files.\n".repeat(20));
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toMatch(/writing\s+\d+s · ~\d+ tokens · esc to interrupt/),
    );
    app.h().onStreamEnd();
    app.h().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toMatch(/✓ done in \d+s · 2 tools/),
    );
    expect(viewport(app.terminal)).not.toContain("esc to interrupt");
  });

  it("says of a running command for how long it runs, what it printed last, and that nothing comes any more", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    cleanups.push(() => void vi.useRealTimers());
    const app = await mount({ columns: 120 });
    const command = { id: "t1", name: "shell", detail: "bash build.sh" } as const;
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    app.h().onTool({ ...command, state: "running" });
    app.h().onToolOutput?.("t1", ["reading 212 files", "compiling src/part4.js"]);
    vi.setSystemTime(Date.now() + 12_000);
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toMatch(
        /running bash build\.sh for 1\ds · compiling src\/part4\.js(?: +1\ds)? · esc to interrupt/u,
      ),
    );
    expect(viewport(app.terminal)).not.toContain("no output");
    vi.setSystemTime(Date.now() + 28_000);
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toMatch(
        /running bash build\.sh for 4\ds · compiling src\/part4\.js — no output for 4\ds/u,
      ),
    );
    // The time of a question to the person is no silence of the command.
    app.h().onApproval({ id: "q", command: "rm -r out", risk: "asks" } as never);
    vi.setSystemTime(Date.now() + 60_000);
    app.h().onApprovalResolved?.("q");
    await vi.waitFor(() => expect(viewport(app.terminal)).toMatch(/build\.sh for 1m 4\ds/u));
    expect(viewport(app.terminal)).not.toContain("no output");
    app.h().onTool({ ...command, state: "ok" });
    await vi.waitFor(() => expect(viewport(app.terminal)).not.toContain("build.sh for"));
  });

  it("names silence: a calm note, then a warning with the way out (OMEGA_TUI_STALL_NOTICE_MS)", async () => {
    const app = await mount({ env: { OMEGA_TUI_STALL_NOTICE_MS: "2000" } });
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    await vi.waitFor(() => expect(viewport(app.terminal)).toContain("no data for 1s"), {
      timeout: 4_000,
    });
    await vi.waitFor(
      () =>
        expect(viewport(app.terminal)).toMatch(
          /! waiting for provider — no data for [23]s\s+\d+s · esc to stop, then ↑ to resend/,
        ),
      { timeout: 5_000 },
    );
    // Data arriving clears it at once.
    app.h().onStreamDelta("finally\n");
    await vi.waitFor(() => expect(viewport(app.terminal)).not.toContain("no data for"));
  });

  it("says what a silent local server does, and does not call it stalled", async () => {
    const app = await mount({ env: { OMEGA_TUI_STALL_NOTICE_MS: "1000" } });
    const answered = noteLocalModelWait(STATUS.model, "the server is loading the model");
    cleanups.push(answered);
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    await vi.waitFor(
      () =>
        expect(viewport(app.terminal)).toMatch(
          /the server is loading the model\s+[2-9]s · esc to interrupt/,
        ),
      { timeout: 8_000 },
    );
    expect(viewport(app.terminal)).not.toContain("no data for");
    answered();
    await vi.waitFor(() => expect(viewport(app.terminal)).not.toContain("loading the model"));
  }, 15_000);

  it("output the controller holds back (validated before it is shown) keeps the line alive: no stall over a healthy held stream", async () => {
    const app = await mount({ env: { OMEGA_TUI_STALL_NOTICE_MS: "2000" } });
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    const started = Date.now();
    const timer = setInterval(() => app.h().onStreamHeld?.(64), 300);
    try {
      while (Date.now() - started < 3_500) {
        expect(viewport(app.terminal)).not.toContain("no data for");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(viewport(app.terminal)).toMatch(/thinking\s+\d+s · esc to interrupt/);
    } finally {
      clearInterval(timer);
    }
    // When the held stream really goes quiet, the silence is named as before.
    await vi.waitFor(() => expect(viewport(app.terminal)).toContain("no data for"), {
      timeout: 4_000,
    });
  });

  it("after a tool call clears the reasoning, a quiet next model call is still named (the mirrored label went stale)", async () => {
    const app = await mount({ env: { OMEGA_TUI_STALL_NOTICE_MS: "2000" } });
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    app.h().onThinking({ text: "**Checking the loader**", streaming: true });
    app.h().onStatus({ statusLabel: "Checking the loader" }); // what the live controller does with each summary
    app.h().onStreamDelta("Let me look.\n");
    app.h().onMessage({ id: "a-seg-1", role: "assistant", text: "Let me look.\n" }); // settles the narration, clears reasoning
    app.h().onTool({ id: "t1", name: "read_file", state: "running", detail: "src/loader.ts" });
    app.h().onTool({ id: "t1", name: "read_file", state: "ok", detail: "src/loader.ts" });
    await vi.waitFor(
      () => expect(viewport(app.terminal)).toMatch(/! waiting for provider — no data for [23]s/),
      { timeout: 5_000 },
    );
  });

  it("a one-off note in the status label (sleep-inhibitor) rides beside the phase in the detailed view only", async () => {
    const note =
      "sleep-inhibitor: `systemd-inhibit` unavailable — this machine may sleep during long turns.";
    const home = mkdtempSync(path.join(tmpdir(), "omega-verbose-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(path.join(home, "tui-preferences.json"), JSON.stringify({ stepsOpen: true }));
    const app = await mount({ verboseHome: home });
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    app.h().onStatus({ statusLabel: note });
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toMatch(
        /thinking · this machine may go to sleep/,
      ),
    );

    const plain = await mount({ quiet: true });
    plain.h().onStatus({ busy: true, statusLabel: "thinking" });
    plain.h().onStatus({ statusLabel: note });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(plain.stdout.written).not.toContain("sleep-inhibitor");
    expect(viewport(app.terminal)).not.toContain("sleep-inhibitor");
  });

  it("counts a retry wait down", async () => {
    const app = await mount();
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    app.h().onStatus({
      statusLabel: formatTurnRetryStatus({
        retry: 1,
        maxRetries: 2,
        delayMs: 3_000,
        reason: "rate limited",
        error: new Error("429"),
      }),
    });
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toContain("↻ retrying in 3s · rate limited · attempt 1 of 2"),
    );
    await vi.waitFor(() => expect(viewport(app.terminal)).toContain("retrying in 1s"), {
      timeout: 4_000,
    });
  });

  it("a failed turn leaves ✗ with its reason in the status line", async () => {
    const app = await mount();
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    app.h().onMessage({
      id: "err-1",
      role: "system",
      text: "Message failed: the provider is overloaded.\nTry again shortly.\n[TUI-TURN-001]",
    });
    app.h().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toMatch(/✗ failed after \d+s — the provider is overloaded/),
    );
  });

  it("an interrupted turn says so, with how long it ran", async () => {
    const app = await mount();
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    await pause(50);
    app.h().onStatus({ busy: false, statusLabel: "interrupted" });
    await vi.waitFor(() => expect(viewport(app.terminal)).toMatch(/■ interrupted after \d+s/));
  });

  it("names a background task in the row at the bottom with its clock, and says how it ended", async () => {
    const app = await mount();
    app.processes.push({
      id: "bg-1",
      kind: "background-task",
      label: "research the auth flow",
      status: "running",
      startedAt: new Date(Date.now() - 64_000).toISOString(),
      detail: "researcher",
    });
    app.h().onStatus({ bgTasks: 1 });
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toMatch(/research the auth flow, 1m/),
    );
    app.processes[0] = { ...app.processes[0]!, status: "done" };
    app.h().onStatus({ bgTasks: 0 });
    await vi.waitFor(() =>
      expect(viewport(app.terminal)).toMatch(/research the auth flow done after 1m 0\ds/),
    );
    expect(viewport(app.terminal)).not.toMatch(/research the auth flow, 1m/);
  });

  it("paints nothing while idle, and repaints at no more than about 10 frames a second while busy", async () => {
    const app = await mount();
    await pause(300);
    const idleFrom = app.stdout.written.length;
    await pause(1_500);
    expect(app.stdout.written.length - idleFrom).toBe(0);
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    await pause(200);
    // One repaint can reach the terminal as several writes (cursor hide, erase, rows), so writes less
    // than 20 ms apart count as one frame.
    const stamps: number[] = [];
    const write = app.stdout.write;
    app.stdout.write = (chunk: string): boolean => {
      stamps.push(performance.now());
      return write(chunk);
    };
    await pause(2_000);
    app.stdout.write = write;
    const frames = stamps.filter((at, i) => i === 0 || at - stamps[i - 1]! >= 20).length;
    expect(frames).toBeGreaterThan(5); // it is alive
    expect(frames).toBeLessThanOrEqual(24); // ~10 fps spinner + the 1 Hz clock, with slack for timer jitter

    // A running tool and a streaming answer add no spinners of their own: the line is the one animation.
    app.h().onTool({ id: "t1", name: "shell", state: "running", detail: "npm test" });
    app.h().onTool({ id: "t2", name: "read_file", state: "running", detail: "a.ts" });
    app.h().onStreamDelta("partial line without a newline");
    await vi.waitFor(() => expect(viewport(app.terminal)).toContain("running tests"));
    await pause(200);
    const busyStamps: number[] = [];
    app.stdout.write = (chunk: string): boolean => {
      busyStamps.push(performance.now());
      return write(chunk);
    };
    await pause(2_000);
    app.stdout.write = write;
    const busyFrames = busyStamps.filter(
      (at, i) => i === 0 || at - busyStamps[i - 1]! >= 20,
    ).length;
    expect(busyFrames).toBeLessThanOrEqual(30); // line 10 fps + one 1 Hz clock per running tool + the line's clock
  }, 20_000);

  it("keeps the line to one row at 40 columns", async () => {
    const app = await mount({ columns: 40, rows: 24 });
    app.h().onStatus({ busy: true, statusLabel: "thinking" });
    app.h().onThinking({
      text: "**An unusually long reasoning summary for a narrow terminal**",
      streaming: true,
    });
    app.h().onStreamDelta("x".repeat(40_000));
    await vi.waitFor(() => expect(viewport(app.terminal)).toMatch(/writing\s+\d+s/));
    const row = viewport(app.terminal)
      .split("\n")
      .find((line) => /writing\s+\d+s/.test(line))!;
    expect(row.trimEnd().length).toBeLessThanOrEqual(40);
  });
});
