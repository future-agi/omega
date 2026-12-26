import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * X03 (FR-01, audit run s11-tour-80): the ways to connect a model inside the TUI, rendered by the real Ink
 * into a headless terminal at 80 and 60 columns. A scripted controller stands in for the live one: its
 * `loginOAuth` asks the terms through the hooks exactly as the live controller does, then stops at the
 * browser step (recorded, never run). The real terminal run is login-first-screen.pty.test.ts.
 *
 * Ink paints no repainting region when it believes it runs in CI (`is-in-ci`, read once at import);
 * pinned off for this file before Ink loads, restored afterwards.
 */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { render as inkRender } from "ink";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";

import { Terminal } from "@xterm/headless";
import { ChatApp } from "./App.js";
import { SUBSCRIPTION_TERMS_NOTICE } from "../../auth-command.js";
import { TERMS_DECLINED_LINE, type TuiOAuthLoginHooks } from "./oauth-login-relay.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

class TerminalStdout extends EventEmitter {
  readonly isTTY = true;
  constructor(readonly columns: number, readonly rows: number, private readonly terminal: Terminal) {
    super();
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    return true;
  };
}

class KeyStdin extends EventEmitter {
  readonly isTTY = true;
  private pending: string | null = null;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    const chunk = this.pending;
    this.pending = null;
    return chunk;
  }
  type(chunk: string): void {
    this.pending = chunk;
    this.emit("readable");
  }
}

const STATUS: TuiStatus = {
  model: "echo", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
  costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready"
};

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function rowsOf(terminal: Terminal, from: "history" | "viewport"): string[] {
  const buffer = terminal.buffer.active;
  const line = (i: number): string => buffer.getLine(i)?.translateToString(true) ?? "";
  return from === "history"
    ? Array.from({ length: buffer.length }, (_, i) => line(i))
    : Array.from({ length: terminal.rows }, (_, i) => line(buffer.baseY + i));
}
const flat = (rows: readonly string[]): string => rows.join("\n").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");

interface Mounted {
  readonly terminal: Terminal;
  readonly stdin: KeyStdin;
  /** What happened, in order: "card", "proceed", "browser". */
  readonly events: string[];
}

/** A brand-new machine's first screen (no model): the ways to connect, open for long enough to be read. */
async function openWays(columns: number, rows: number): Promise<Mounted> {
  const terminal = new Terminal({ cols: columns, rows, scrollback: 5000, allowProposedApi: true, convertEol: true });
  const stdout = new TerminalStdout(columns, rows, terminal);
  const stdin = new KeyStdin();
  const events: string[] = [];
  const controller: ChatTuiController = {
    start(h: TuiEventHandlers) {
      h.onModelOptions([{ vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" }]);
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit() {},
    interrupt() {},
    resolveApproval() {},
    async loginOAuth(vendor: string, hooks?: TuiOAuthLoginHooks) {
      const acknowledged = await hooks?.confirmTerms?.({ vendor, notice: SUBSCRIPTION_TERMS_NOTICE }).then((ok) => { events.push("card"); return ok; });
      if (acknowledged !== true) return { ok: false, declined: true, reason: TERMS_DECLINED_LINE };
      hooks?.onProceed?.();
      events.push("proceed");
      await pause(50);
      events.push("browser"); // the stand-in browser step: recorded, nothing opens
      return { ok: false, reason: "the stand-in browser step ends here" };
    },
  };
  const instance = inkRender(
    <ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={columns} rows={rows}
      keymapStore={{ load: () => ({}), save: () => {} }} detectReusableLogins={() => []} />,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false }
  );
  cleanups.push(() => { instance.unmount(); instance.cleanup(); terminal.dispose(); });
  await vi.waitFor(() => expect(flat(rowsOf(terminal, "viewport"))).toContain("Connect a model"));
  await pause(CONSENT_SHORTCUT_ARM_MS + 400);
  return { terminal, stdin, events };
}

/** `Sign in with ChatGPT, Claude or another account` → ChatGPT, the first of the plans: its terms are asked. */
async function chooseChatGpt({ terminal, stdin }: Mounted): Promise<void> {
  stdin.type("\r");
  await vi.waitFor(() => expect(flat(rowsOf(terminal, "viewport"))).toContain("❯ ChatGPT (OpenAI)"));
  await pause(100);
  stdin.type("\r");
  await vi.waitFor(() => expect(flat(rowsOf(terminal, "viewport"))).toContain("Before you sign in"));
  await pause(100);
}

/** The card's notice rows; checks they are the notice in order and that no row breaks early. */
function expectCardWrapped(viewport: readonly string[], columns: number): void {
  const start = viewport.findIndex((row) => row.trim() !== "" && SUBSCRIPTION_TERMS_NOTICE.startsWith(row.trim()));
  expect(start, viewport.join("\n")).toBeGreaterThanOrEqual(0);
  const rows: string[] = [];
  for (let i = start; i < viewport.length; i += 1) {
    const inner = viewport[i]!.trim();
    if (inner.length === 0) break;
    rows.push(inner);
  }
  expect(rows.join(" ")).toBe(SUBSCRIPTION_TERMS_NOTICE);
  for (let i = 0; i + 1 < rows.length; i += 1) {
    expect(rows[i]!.length + 1 + rows[i + 1]!.split(" ")[0]!.length, `row ${i} breaks early at ${columns} columns`).toBeGreaterThanOrEqual(columns - 2);
  }
  for (const row of viewport) expect(row.length).toBeLessThanOrEqual(columns);
}

describe("the ways to connect a model in the TUI (X03)", () => {
  it("has one line for each way that can work here, the plans marked, and nothing about files", async () => {
    const { terminal } = await openWays(80, 24);
    const menu = rowsOf(terminal, "viewport").join("\n");
    expect(menu).toMatch(/❯ Sign in with ChatGPT, Claude or another account\n {3}Paste an API key\n {3}Another service with its own address\n {3}Future AGI gateway\n/);
    expect(menu).not.toMatch(/login found on this computer|connect\.json|0600/);
  });

  for (const columns of [80, 60]) {
    it(`${columns} columns: choosing a plan shows the wrapped terms of that company before anything starts`, async () => {
      const mounted = await openWays(columns, 24);
      const { terminal, stdin, events } = mounted;
      await chooseChatGpt(mounted);
      expectCardWrapped(rowsOf(terminal, "viewport"), columns);
      expect(flat(rowsOf(terminal, "history"))).not.toMatch(/starting .* OAuth/i);
      expect(events).toEqual([]);
      await pause(CONSENT_SHORTCUT_ARM_MS + 25);
      stdin.type("y");
      await vi.waitFor(() => expect(events).toEqual(["card", "proceed", "browser"]));
      await vi.waitFor(() => expect(flat(rowsOf(terminal, "history"))).toContain("starting ChatGPT (OpenAI) OAuth sign-in… complete authorization, then return here."));
      expect(flat(rowsOf(terminal, "history"))).not.toMatch(/Re-run interactively|Refusing without acknowledgment/);
    });
  }

  it("the Enter that chose the plan does not acknowledge; 'n' returns to the plans with one line and no browser step", async () => {
    const mounted = await openWays(80, 24);
    const { terminal, stdin, events } = mounted;
    await chooseChatGpt(mounted);
    stdin.type("\r");
    await pause(150);
    expect(events).toEqual([]);
    expect(flat(rowsOf(terminal, "viewport"))).toContain("Before you sign in");
    stdin.type("n");
    await vi.waitFor(() => expect(flat(rowsOf(terminal, "history"))).toContain(`${TERMS_DECLINED_LINE} Pick another way to connect below.`));
    await vi.waitFor(() => expect(flat(rowsOf(terminal, "viewport"))).toContain("❯ ChatGPT (OpenAI)"));
    expect(events).toEqual(["card"]);
    const history = flat(rowsOf(terminal, "history"));
    expect(history).not.toMatch(/opening your browser/i);
    expect(history.split("not acknowledged").length - 1).toBe(1);
  });
});
