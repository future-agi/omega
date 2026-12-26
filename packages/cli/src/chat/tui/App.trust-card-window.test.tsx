import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink paints nothing when it believes it runs in CI (read once at import), so it is pinned off before Ink loads. */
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
import {
  projectProviderEntries,
  projectProviderLine,
  unconfirmedProjectProviders,
} from "../../connect/project-provider-boundary.js";
import { buildTrustCeremony, savedDirectoryTrustDecision } from "../directory-trust.js";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import type { TuiStatus } from "./types.js";

/** A terminal window: every byte Ink writes goes to a headless terminal of the same size. */
class Window extends EventEmitter {
  readonly isTTY = true;
  readonly terminal: Terminal;
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
    this.terminal = new Terminal({
      cols: columns,
      rows,
      scrollback: 5000,
      allowProposedApi: true,
      convertEol: true,
    });
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    return true;
  };
  /** The window's size changes; `announce` is the event by which the app learns it. */
  resize(columns: number, rows: number, announce: boolean): void {
    this.terminal.resize(columns, rows);
    Object.assign(this, { columns, rows });
    if (announce) this.emit("resize");
  }
  /** The window's size changes without a resize event: the app learns it when it asks. */
  resizeUnseen(columns: number, rows: number): void {
    this.terminal.resize(columns, rows);
    this.unseen = { columns, rows };
  }
  private unseen: { columns: number; rows: number } | undefined;
  _refreshSize(): void {
    if (this.unseen === undefined) return;
    Object.assign(this, this.unseen);
    this.unseen = undefined;
    this.emit("resize");
  }
  /** All that was written, what has scrolled away included, without spaces. */
  written(): string {
    const { active } = this.terminal.buffer;
    return packed(
      Array.from(
        { length: active.length },
        (_, row) => active.getLine(row)?.translateToString(true) ?? "",
      ),
    );
  }
  screen(): string[] {
    const buffer = this.terminal.buffer.active;
    return Array.from(
      { length: this.rows },
      (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
    );
  }
}

class Keys extends EventEmitter {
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
  async press(chunk: string): Promise<void> {
    this.pending = chunk;
    this.emit("readable");
    await pause(120);
  }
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
const ESC = String.fromCharCode(27);
const UP = `${ESC}[A`;
/** The first words of what a yes allows, on this computer. */
const MEANS = /Itcanthenrun|Omegathenfollows/u;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const packed = (rows: readonly string[]): string => rows.join("").replace(/[\s│╭╮╰╯─]/gu, "");

/** Waits until the screen, without spaces, shows this: a busy machine may draw it later than the key was pressed. */
const seen = (window: Window, words: RegExp): Promise<void> =>
  vi.waitFor(() => expect(packed(window.screen())).toMatch(words), { timeout: 8_000 });

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The launch card of a folder with two providers, in a window of this size. */
async function openCard(columns: number, rows: number, names: readonly string[]) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-trust-window-")));
  const folder = path.join(root, ...names);
  const env = { OMEGA_HOME: path.join(root, "home") } as NodeJS.ProcessEnv;
  mkdirSync(path.join(folder, ".omega"), { recursive: true });
  // The detailed view: it draws the note about the answer at a start, which these tests read.
  mkdirSync(env.OMEGA_HOME!, { recursive: true });
  writeFileSync(path.join(env.OMEGA_HOME!, "tui-preferences.json"), JSON.stringify({ stepsOpen: true }));
  const providers = {
    p1: { baseUrl: "https://one.example.test/v1", defaultModel: "m1", auth: { env: "P1_KEY" } },
    p2: { baseUrl: "https://two.example.test/v1", defaultModel: "m2", auth: { env: "P2_KEY" } },
  };
  writeFileSync(
    path.join(folder, ".omega", "models.json"),
    JSON.stringify({ version: 1, providers }),
  );
  const window = new Window(columns, rows);
  const keys = new Keys();
  const app = render(
    <ChatApp
      controller={createMockTuiController()}
      initialStatus={STATUS}
      trustCeremony={buildTrustCeremony({ workspaceRoot: folder, homeDir: "/home/dev" })}
      workspaceRoot={folder}
      env={env}
    />,
    {
      stdout: window as unknown as NodeJS.WriteStream,
      stderr: window as unknown as NodeJS.WriteStream,
      stdin: keys as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  cleanups.push(() => {
    app.unmount();
    app.cleanup();
    window.terminal.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  // The narrowest windows cut even this row.
  if (columns < 20) await pause(1_500);
  else {
    await vi.waitFor(
      () => expect(window.screen().join("\n")).toMatch(/Not now/u),
      {
        timeout: 8_000,
      },
    );
  }
  await pause(400); // the folder's list is read after the first draw
  const all = projectProviderEntries(folder, env);
  expect(all.map((entry) => entry.id)).toEqual(["p1", "p2"]);
  return {
    window,
    keys,
    drawn: () =>
      all
        .filter((entry) => packed(window.screen()).includes(packed([projectProviderLine(entry)])))
        .map((entry) => entry.id),
    saved: () => savedDirectoryTrustDecision({ workspaceRoot: folder, env }),
    approved: () => {
      const waiting = unconfirmedProjectProviders(folder, env).map((entry) => entry.id);
      return all.map((entry) => entry.id).filter((id) => !waiting.includes(id));
    },
    trust: async () => {
      // The Enter that finds the window changed starts the card's wait again: press as a person does, until it counts.
      const asking = (): boolean => /do you trust the folder/iu.test(window.screen().join("\n"));
      for (let press = 0; press < 3 && asking(); press += 1) {
        await promptTakesEnter();
        await keys.press("\r");
        await pause(300);
      }
      // A low window has scrolled past it: what comes behind it takes more rows than there are.
      await vi.waitFor(
        () => expect(window.written()).toMatch(/Trusted(?:fromnowon|forthischatonly)/u),
        { timeout: 8_000 },
      );
    },
  };
}

const hidden = (codePoint: number, count: number): string =>
  `b${String.fromCodePoint(codePoint).repeat(count)}`;
const threeHidden = Array.from({ length: 3 }, () => hidden(0x200b, 70));
const longPlain = Array.from({ length: 8 }, (_, index) => `${index}${"n".repeat(210)}`);

describe("the trust card of a folder whose path does not fit the window", () => {
  it.each([
    [
      "70 hidden characters in each of three names",
      80,
      24,
      [...threeHidden, "z-END"],
      ["p1", "p2"],
    ],
    ["1,700 plain characters", 80, 24, [...longPlain, "z-END"], ["p1", "p2"]],
    ["1,700 plain characters", 100, 40, [...longPlain, "z-END"], ["p1", "p2"]],
    ["45 hidden characters", 40, 18, [hidden(0x3164, 45), "z-END"], []],
    ["20 hidden characters", 24, 10, [hidden(0x200b, 20), "z-END"], []],
  ] as const)(
    "%s at %sx%s: the choices and the folder's name stay, and only what is drawn is approved",
    async (_name, columns, rows, names, expected) => {
      const { window, keys, drawn, approved, trust } = await openCard(columns, rows, names);
      expect(packed(window.screen())).toContain("z-END");
      expect(packed(window.screen())).toContain("\u2026");
      await promptTakesEnter();
      await keys.press(UP);
      await seen(window, /❯Yes/u);
      const screen = window.screen().join("\n");
      expect(screen).toMatch(/❯ Yes *$/mu);
      expect(screen).toMatch(/^ *Not now/mu);
      if (rows > 17) expect(screen).toContain("Enter chooses · Esc back"); // below that the words about what a yes allows come first
      expect(drawn()).toEqual(expected);
      expect(screen.includes("Window too small")).toBe(expected.length < 2);
      await trust();
      expect(approved()).toEqual(expected);
    },
    20_000,
  );

  const TRUSTED = /Trusted(?:fromnowon|forthischatonly)/u;
  /** Longer than a card must have been on the screen after a resize before Enter can give trust. */
  const SEEN_AFTER_RESIZE_MS = 900;
  const expectNoTrust = (window: Window, approved: () => string[]): void => {
    expect(window.written()).not.toMatch(TRUSTED);
    expect(approved()).toEqual([]);
  };
  const noTrust = async (window: Window, approved: () => string[]): Promise<void> => {
    await pause(400);
    expectNoTrust(window, approved);
  };

  it.each([
    ["Up and Enter", 80, 24, `${UP}\r`],
    ["Space, Up and Enter", 80, 30, ` ${UP}\r`],
    ["Space, Up and Enter", 24, 9, ` ${UP}\r`],
  ] as const)(
    "%s in one read at %sx%s: Enter answers nothing that was not on the screen yet",
    async (_name, columns, rows, burst) => {
      const { window, keys, approved } = await openCard(columns, rows, ["plain"]);
      await promptTakesEnter();
      await seen(window, /❯Notnow/u);
      await keys.press(burst);
      await noTrust(window, approved);
      expect(window.screen().join("\n")).toMatch(/Not now/u);
    },
    20_000,
  );

  it.each([
    ["one by one", [" ", UP, "\r"]],
    ["in one read", [` ${UP}\r`]],
  ])(
    "in a window too small for trust an answer is not kept when trust was asked for: %s, Enter says not now once",
    async (_name, reads) => {
      const { window, keys, saved } = await openCard(24, 6, ["plain"]);
      await promptTakesEnter();
      for (const read of reads) await keys.press(read);
      await vi.waitFor(() => expect(window.screen().join("\n")).not.toMatch(/Not now/u), {
        timeout: 8_000,
      });
      expect(saved()).toBeUndefined();
    },
    20_000,
  );

  it("after such a read, one more Enter gives the answer that is now on the screen", async () => {
    const { window, keys, approved, trust } = await openCard(80, 30, ["plain"]);
    await promptTakesEnter();
    await seen(window, /❯Notnow/u);
    await keys.press(` ${UP}\r`);
    await noTrust(window, approved);
    await trust();
    expect(approved()).toEqual(["p1", "p2"]);
  }, 20_000);

  it.each([
    [80, 30],
    [80, 24],
    [80, 16],
  ] as const)(
    "a window of %sx%s that changes its size: Enter gives no trust until the card has been seen again",
    async (columns, rows) => {
      const sizes = [24, 40, 80, 100].flatMap((to) =>
        [6, 12, 24, 40].map((high) => [to, high] as const),
      );
      for (const wait of [0, 40]) {
        const cards = await Promise.all(
          sizes
            .filter(([to, high]) => to !== columns || high !== rows)
            .map(async (size) => ({ size, ...(await openCard(columns, rows, ["plain"])) })),
        );
        for (const { size, window, keys } of cards) {
          await keys.press(UP);
          window.resize(...size, true);
          if (wait > 0) await pause(wait);
          await keys.press("\r");
        }
        await pause(400);
        for (const { window, approved } of cards) expectNoTrust(window, approved);
      }
    },
    60_000,
  );

  it.each([
    ["smaller", 80, 12],
    ["larger", 100, 34],
  ] as const)(
    "Enter asks for the size of a window made %s before it gives trust",
    async (_name, columns, rows) => {
      const { window, keys, approved } = await openCard(80, 30, ["plain"]);
      await keys.press(UP);
      window.resizeUnseen(columns, rows);
      await pause(SEEN_AFTER_RESIZE_MS);
      await keys.press("\r");
      await noTrust(window, approved);
    },
    20_000,
  );

  it("Enter gives no trust while a busy app has not drawn the card at the window's new size", async () => {
    const { window, keys, approved } = await openCard(80, 30, ["plain"]);
    await keys.press(UP);
    window.resizeUnseen(80, 12);
    const until = performance.now() + SEEN_AFTER_RESIZE_MS;
    while (performance.now() < until);
    await keys.press("\r");
    await noTrust(window, approved);
  }, 20_000);

  it("after many resizes in a row Enter gives trust once the card has been seen again", async () => {
    const { window, keys, approved, trust } = await openCard(80, 30, ["plain"]);
    await keys.press(UP);
    for (let step = 1; step <= 12; step += 1) {
      window.resize(80 + (step % 12), 30 + (step % 4), true);
      if (step % 3 === 0) await pause(20);
    }
    await keys.press("\r");
    await noTrust(window, approved);
    await pause(SEEN_AFTER_RESIZE_MS);
    await trust();
    expect(approved()).toEqual(["p1", "p2"]);
  }, 20_000);

  it("a window that changes and changes back is a change of size too", async () => {
    const { window, keys, approved } = await openCard(80, 30, ["plain"]);
    await keys.press(UP);
    window.resize(60, 20, true);
    window.resize(80, 30, true);
    await keys.press("\r");
    await noTrust(window, approved);
  }, 20_000);

  it.each([
    ["Enter on Not now", ["\r"], /Nottrusted(?:fromnowon|inthischat)|typeatask/u],
    ["Esc", [ESC], /Nottrustedinthischat.*asksagain\.\/trustchangesthat/su],
    ["an arrow", [UP], /❯Yes/u],
  ] as const)(
    "%s works at once after a resize",
    async (_name, pressed, shown) => {
      const { window, keys } = await openCard(80, 30, ["plain"]);
      await promptTakesEnter();
      window.resize(80, 12, true);
      for (const key of pressed) await keys.press(key);
      await vi.waitFor(() => expect(window.written()).toMatch(shown), { timeout: 8_000 });
    },
    20_000,
  );

  it.each([
    ["smaller", 80, 12, []],
    ["larger", 100, 34, ["p1", "p2"]],
  ] as const)(
    "Enter a while after the window was made %s trusts, with the providers on the screen",
    async (_name, columns, rows, expected) => {
      const { window, keys, drawn, approved, trust } = await openCard(80, 30, ["plain"]);
      await keys.press(UP);
      expect(drawn()).toEqual(["p1", "p2"]);
      window.resize(columns, rows, true);
      await pause(SEEN_AFTER_RESIZE_MS);
      await trust();
      expect(approved()).toEqual(expected);
    },
    20_000,
  );

  it("approves them in the same window when its size did not change", async () => {
    const { keys, approved, trust } = await openCard(80, 30, ["plain"]);
    await keys.press(UP);
    await trust();
    expect(approved()).toEqual(["p1", "p2"]);
  }, 20_000);

  it("an open preview leaves the choices, the keys and the approved providers on the screen", async () => {
    const { window, keys, drawn, approved, trust } = await openCard(80, 24, [
      ...longPlain,
      "z-END",
    ]);
    await keys.press("p");
    await seen(window, /Hidewhatthefolderbrings/u);
    await promptTakesEnter(); // the folder may be in other rows now
    await keys.press(UP);
    await seen(window, /❯Yes/u);
    const screen = window.screen().join("\n");
    expect(screen).toContain("Hide what the folder brings");
    expect(screen).toContain("❯ Yes");
    expect(screen).toMatch(/Enter/u);
    const shown = drawn();
    await trust();
    expect(approved()).toEqual(shown);
  }, 20_000);
});

describe("the trust card in a window of nine to twelve rows", () => {
  it.each([
    [24, 9],
    [24, 10],
    [30, 12],
    [40, 12],
  ] as const)(
    "at %sx%s the title, the folder's name, the risk and both choices are on the screen",
    async (columns, rows) => {
      const { window, keys } = await openCard(columns, rows, ["plain"]);
      for (const choice of [/❯ Not now/u, /❯ Yes *$/mu]) {
        await vi.waitFor(() => expect(window.screen().join("\n")).toMatch(choice), { timeout: 8_000 });
        const screen = window.screen().join("\n");
        expect(screen).toContain("Do you trust the folder");
        expect(packed(window.screen())).toMatch(/\/plain/u);
        expect(packed(window.screen())).toMatch(MEANS);
        expect(screen).toMatch(/^[ ❯]*Yes *$/mu);
        expect(screen).toMatch(/^[ ❯]*Not now/mu);
        await keys.press(UP);
      }
    },
    20_000,
  );

  it("typed text leaves the title, the folder's name and the choices on the screen", async () => {
    const { window, keys } = await openCard(24, 10, ["plain"]);
    await promptTakesEnter();
    await keys.press("hello");
    await seen(window, /›hello▍/u);
    const screen = window.screen().join("\n");
    expect(screen).toContain("Do you trust the folder");
    expect(packed(window.screen())).toMatch(/\/plain/u);
    expect(screen).toMatch(/^ *Yes *$/mu);
    expect(screen).toMatch(/^ *Not now/mu); // Enter sends the words, so no answer is marked
  }, 20_000);

  it("the card says when the answer counts for this chat only, in a row of its own or in the answers", async () => {
    const { window, keys } = await openCard(24, 9, ["plain"]);
    await promptTakesEnter(); // a key counts once the card could be read for 600 ms
    expect(packed(window.screen())).not.toMatch(/thischatonly/u);
    await keys.press(" ");
    await seen(window, /thischatonly/u);
    await promptTakesEnter();
    await keys.press(" ");
    await vi.waitFor(() => expect(packed(window.screen())).not.toMatch(/thischatonly/u), { timeout: 8_000 });
    const screen = window.screen().join("\n");
    expect(screen).toContain("Do you trust the folder");
    expect(packed(window.screen())).toMatch(/\/plain/u);
  }, 20_000);
});

describe("trust needs the title, the folder's name, the risk and the choice on the screen", () => {
  const STATES = {
    plain: [],
    once: [" "],
    preview: ["p"],
    pasted: [`${ESC}[200~hello${ESC}[201~`, "\u0015"], // the words went into the message line, and away again
  } as const;
  type State = keyof typeof STATES;
  /** The notice of either answer. The group is there for "Not now". */
  const ANSWERED = /(Nottrusted(?:fromnowon|inthischat))|Trusted(?:fromnowon|forthischatonly)/u;
  const ALL: readonly State[] = ["plain", "once", "preview", "pasted"];

  /** Opens the card, brings it into a state, chooses trust and presses Enter: what the screen said, and the answer. */
  async function answer(columns: number, rows: number, name: string, state: State) {
    const { window, keys } = await openCard(columns, rows, [name]);
    await promptTakesEnter(); // a key counts once the card could be read for 600 ms
    for (const key of STATES[state]) await keys.press(key);
    if (STATES[state].length > 0) await promptTakesEnter(); // the folder may be in other rows now
    await keys.press(UP);
    // Ten columns by three rows hold nothing that can be read.
    if (columns > 10) await seen(window, /❯Yes|oosmall:enlarge|oosmalltotrust/u);
    await promptTakesEnter(); // a word of the card that went makes room, and the folder is drawn in other rows
    const screen = packed(window.screen()).replaceAll("↳", ""); // the mark of a continued row
    await keys.press("\r");
    await vi.waitFor(() => expect(window.written()).toMatch(ANSWERED), {
      timeout: 8_000,
    });
    return { screen, trusted: ANSWERED.exec(window.written())?.[1] === undefined };
  }

  /** The states in which trust can be given, for a plain name and for one with a hidden character. */
  it.each([
    [40, 10, ALL, ALL],
    [40, 9, ALL, ALL],
    [40, 8, ALL, ["plain", "once", "pasted"]],
    [30, 9, ALL, ALL],
    [24, 9, ALL, ALL],
    [24, 8, ALL, ["plain", "once", "pasted"]],
    [40, 7, ["plain", "once", "pasted"], []],
    [24, 6, [], []],
    [40, 6, [], []],
    [40, 5, [], []],
    [80, 5, [], []],
    [20, 5, [], []],
    [10, 3, [], []],
  ] as const)(
    "at %sx%s",
    async (columns, rows, plain, withHidden) => {
      for (const [name, shown, expected] of [
        ["plain", "/plain", plain],
        ["a\u200bplain", "a\\u200bplain", withHidden],
      ] as const) {
        const answers = await Promise.all(
          ALL.slice(0, -1).map((state) => answer(columns, rows, name, state)),
        );
        // One keyboard for the whole process: text typed at one card is text for the others too.
        if (plain.length > 0) answers.push(await answer(columns, rows, name, "pasted"));
        expect(ALL.filter((_, index) => answers[index]?.trusted)).toEqual(expected);
        for (const { screen, trusted } of answers) {
          if (trusted) {
            for (const part of ["Doyoutrustthefolder", shown, "❯Yes", "Notnow"]) expect(screen).toContain(part);
            expect(screen).toMatch(MEANS);
          } else {
            expect(screen).not.toMatch(/❯Yes/u);
            // Ten columns by three rows hold nothing that can be read.
            if (columns > 10)
              expect(screen).toMatch(/Windowtoosmalltotrust|Toosmall(?::enlargeit|totrust)/u);
          }
        }
      }
    },
    60_000,
  );

  it.each([
    [24, 6],
    [40, 4],
    [10, 3],
  ] as const)(
    "at %sx%s Enter says not now and Esc decides nothing",
    async (columns, rows) => {
      for (const [key, words] of [
        ["\r", /Nottrusted(?:fromnowon|inthischat)/u],
        [ESC, /Nottrustedinthischat.*asksagain\.\/trustchangesthat/su],
      ] as const) {
        const { window, keys } = await openCard(columns, rows, ["plain"]);
        await pause(700);
        await keys.press(key);
        await vi.waitFor(() => expect(window.written()).toMatch(words), { timeout: 8_000 });
      }
    },
    30_000,
  );

  it("an Enter that comes too soon is answered in words also in a window without a row to spare", async () => {
    const { window, keys } = await openCard(40, 10, ["a\u200bplain"]);
    await promptTakesEnter();
    await keys.press(UP);
    await seen(window, /❯Yes/u);
    await promptTakesEnter();
    window.resize(40, 8, true); // the folder is drawn in other rows, so the wait starts again
    await keys.press("\r");
    await seen(window, /tooearly:pressitagain/u);
    expect(window.written()).not.toMatch(ANSWERED);
  }, 20_000);

  it("trust chosen in a larger window is taken back when the window gets too small, and says so", async () => {
    const { window, keys } = await openCard(40, 12, ["plain"]);
    await keys.press(UP);
    await seen(window, /❯Yes/u);
    window.resize(40, 6, true);
    await pause(700);
    await seen(window, /❯Notnow.*Windowtoosmalltotrust/u);
    await keys.press("\r");
    await vi.waitFor(() => expect(window.written()).toMatch(ANSWERED), { timeout: 8_000 });
    expect(ANSWERED.exec(window.written())?.[1]).toBe("Nottrustedinthischat");
  }, 20_000);

  it.each([
    ["kept", [], /❯YesNotnow/u, "trusted"],
    ["only for now", [" ", UP], /thischatonly/u, undefined],
  ] as const)(
    "how long the answer counts never takes the row that trust needs: %s",
    async (_name, more, said, kept) => {
      const { window, keys, saved } = await openCard(24, 9, ["plain"]);
      await promptTakesEnter();
      await keys.press(UP);
      await seen(window, /❯Yes/u);
      for (const key of more) await keys.press(key);
      await seen(window, said);
      expect(packed(window.screen())).toMatch(/❯Yes/u);
      await promptTakesEnter();
      await keys.press("\r");
      await vi.waitFor(() => expect(window.written()).toMatch(ANSWERED), { timeout: 8_000 });
      expect(saved()).toBe(kept);
    },
    20_000,
  );
});
