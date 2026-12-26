import { EventEmitter } from "node:events";
import { afterAll, expect, it, vi } from "vitest";

/** Ink draws nothing before the end when it believes that it runs in CI (`is-in-ci`, read once at import). */
const savedCiEnv = vi.hoisted(() => {
  const saved = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
  };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { render } from "ink";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiStatus } from "./types.js";

/**
 * Ctrl+L in the terminal that VS Code has too: it erases what `ESC[2J` clears, where others move it up. What the person did in
 * the shell before the chat must be there afterwards all the same.
 */
const STATUS = {
  model: "stub-model",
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
} satisfies TuiStatus;

class Keys extends EventEmitter {
  readonly isTTY = true;
  private pending: string | null = null;
  setRawMode(): this {
    return this;
  }
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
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

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it("Ctrl+L keeps what stood in the shell before the chat", async () => {
  const terminal = new Terminal({
    cols: 100,
    rows: 30,
    scrollback: 500,
    convertEol: true,
    allowProposedApi: true,
  });
  const out = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 100,
    rows: 30,
    write: (text: string | Uint8Array): boolean => {
      terminal.write(text);
      return true;
    },
  });
  const all = (): string => {
    const { active } = terminal.buffer;
    return Array.from(
      { length: active.length },
      (_, at) => active.getLine(at)?.translateToString(true) ?? "",
    ).join("\n");
  };
  for (let row = 1; row <= 12; row += 1) terminal.write(`shell row ${row} \n`);
  const keys = new Keys();
  const chat = render(
    <ChatApp
      controller={createMockTuiController({ schedule: () => {} })}
      initialStatus={STATUS}
      onboarding={false}
    />,
    {
      stdout: out as unknown as NodeJS.WriteStream,
      stderr: out as unknown as NodeJS.WriteStream,
      stdin: keys as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
    },
  );
  try {
    await vi.waitFor(() => expect(all()).toContain("What should we do?"), 60_000);
    terminal.write("\u001b[HGARBAGE\r\n");
    await vi.waitFor(() => expect(all()).toContain("GARBAGE"), 20_000);
    keys.type("\u000c");
    await vi.waitFor(() => {
      const shown = all().split("\n").slice(-30).join("\n");
      expect(shown).not.toContain("GARBAGE");
      expect(shown).toContain("What should we do?");
    }, 20_000);
    for (let row = 2; row <= 12; row += 1) expect(all()).toContain(`shell row ${row} `);
  } finally {
    chat.unmount();
    terminal.dispose();
  }
}, 120_000);
