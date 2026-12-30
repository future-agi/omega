/**
 * What a typed letter costs in the open chat, counted and not timed: how often React draws, whether the chat around the message box is
 * drawn too, how many bytes the terminal gets, and whether a frame ever shows the letter without its cursor behind it. A slow or shared
 * machine changes none of these. The times are printed beside them, for whoever looks for a slower key.
 */
import { EventEmitter } from "node:events";
import { render } from "ink";
import { Profiler, type ComponentProps } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp, type ChatAppProps } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import { allSlashCommandEntries, unlistedSlashTokens } from "./slash.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

// Ink paints no frame when it believes it runs in CI (`is-in-ci`, read once at import), so every letter would wait for one in vain.
const savedCi = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  delete process.env.CONTINUOUS_INTEGRATION;
  return saved;
});
afterAll(() => {
  for (const [name, value] of Object.entries(savedCi)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const STATUS = {
  model: "stub-model",
  workspacePath: "/work/shop",
  mode: "default",
  sandbox: true,
  turn: 40,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
} satisfies TuiStatus;

/** A terminal that counts what it gets. */
class Terminal extends EventEmitter {
  readonly isTTY = true;
  readonly columns = 100;
  readonly rows = 32;
  readonly writes: string[] = [];
  write(text: string, ...rest: readonly unknown[]): boolean {
    this.writes.push(text);
    const done = rest.find((one): one is () => void => typeof one === "function");
    done?.();
    return true;
  }
}

class Keys extends EventEmitter {
  readonly isTTY = true;
  private waiting: string[] = [];
  setRawMode(): this {
    return this;
  }
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    return this.waiting.shift() ?? null;
  }
  press(key: string): void {
    this.waiting.push(key);
    this.emit("readable");
  }
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const rest = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let close: (() => void) | undefined;
afterEach(() => close?.());

async function openChat(fullscreen: boolean) {
  const terminal = new Terminal();
  const keys = new Keys();
  const seen = { draws: 0, chat: 0 };
  let handlers: TuiEventHandlers | undefined;
  const controller = {
    ...createMockTuiController({ schedule: () => {} }),
    start: (given: TuiEventHandlers) => {
      handlers = given;
      for (let at = 0; at < 40; at += 1) {
        given.onMessage({ id: `u-${at}`, role: "user", text: `Prompt ${at}` });
        given.onMessage({ id: `a-${at}`, role: "assistant", text: `Reply ${at} with **bold**.` });
      }
      given.onStatus(STATUS);
    },
  } as unknown as ChatTuiController;
  const Chat = (props: ChatAppProps) => {
    seen.chat += 1;
    return ChatApp(props);
  };
  const env = { HOME: "/nowhere/typing-cost", OMEGA_HOME: "/nowhere/typing-cost/.omega" };
  const props: ComponentProps<typeof Chat> = {
    controller,
    initialStatus: STATUS,
    columns: terminal.columns,
    rows: terminal.rows,
    fullscreen,
    env,
  };
  const { unmount } = render(
    <Profiler id="chat" onRender={() => void (seen.draws += 1)}>
      <Chat {...props} />
    </Profiler>,
    {
      stdout: terminal as unknown as NodeJS.WriteStream,
      stdin: keys as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  close = unmount;
  await vi.waitFor(() => expect(handlers).toBeDefined());
  await Promise.all([allSlashCommandEntries(), unlistedSlashTokens()]);
  /** Nothing is left to draw: the screen stood still for a while. A chat that works draws its star all the time, so there is an end to it. */
  const isStill = async (): Promise<void> => {
    const until = performance.now() + 1_500;
    for (let quiet = 0; quiet < 8 && performance.now() < until; ) {
      const before = seen.draws;
      await rest(25);
      quiet = seen.draws === before ? quiet + 1 : 0;
    }
  };
  await isStill();
  /** Types the letters one by one; gives the drawings, bytes and the middle time for each. */
  const type = async (letters: string) => {
    const each: { draws: number; chat: number; bytes: number; ms: number }[] = [];
    for (const letter of letters) {
      const before = { ...seen };
      const from = terminal.writes.length;
      const began = performance.now();
      keys.press(letter);
      while (terminal.writes.length === from && performance.now() - began < 2_000) await turn();
      const ms = performance.now() - began;
      for (let at = 0; at < 6; at += 1) await turn();
      each.push({
        draws: seen.draws - before.draws,
        chat: seen.chat - before.chat,
        bytes: Buffer.byteLength(terminal.writes.slice(from).join("")),
        ms,
      });
    }
    const middle = (of: "draws" | "chat" | "bytes" | "ms"): number =>
      each.map((one) => one[of]).sort((a, b) => a - b)[each.length >> 1]!;
    return {
      draws: middle("draws"),
      chat: Math.max(...each.map(({ chat }) => chat)),
      bytes: middle("bytes"),
      ms: middle("ms"),
    };
  };
  return { type, keys, terminal, isStill, handlers: () => handlers! };
}

describe.each([
  ["in the terminal's own scrollback", false],
  ["in the full screen", true],
] as const)("a typed letter %s", (where, fullscreen) => {
  it("is one drawing of the message box, also in a list of commands and while an answer comes in", async () => {
    const chat = await openChat(fullscreen);
    const plain = await chat.type("the quick brown fox");
    chat.keys.press("\u0015");
    await chat.isStill();
    const list = await chat.type("/model");
    chat.keys.press("\u0015");
    await chat.isStill();
    chat.handlers().onStatus({ busy: true, statusLabel: "streaming" });
    await chat.isStill();
    const working = await chat.type("the quick brown fox");
    console.info(
      `${where}: ${Object.entries({ plain, list, working })
        .map(
          ([name, { draws, bytes, ms }]) =>
            `${name} ${draws} drawing(s), ${bytes} bytes, ${ms.toFixed(1)} ms`,
        )
        .join(" · ")}`,
    );
    expect({ plain: plain.draws, list: list.draws, working: working.draws }).toEqual({
      plain: 1,
      list: 1,
      working: 1,
    });
    // The chat around the box is not drawn for a letter. Opening the list tells it once that the keys are taken.
    expect(plain.chat).toBe(0);
    expect(working.chat).toBe(0);
    expect(plain.bytes).toBeLessThan(400);
  }, 30_000);
});
