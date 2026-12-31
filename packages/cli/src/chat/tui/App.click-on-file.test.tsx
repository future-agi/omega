/** The whole way of a click in the chat whose message box stays at the bottom: from the report of the mouse to what stands in the message box. */
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Ink draws nothing when it believes that it runs in CI, which it asks once, when it is loaded. */
const saved = vi.hoisted(() => {
  const before = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return before;
});
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { Terminal } from "@xterm/headless";
import { render as inkRender } from "ink";
import { lookForFilesIn } from "./answer-files.js";
import { ChatApp } from "./App.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

class TerminalStdout extends EventEmitter {
  readonly isTTY = true;
  raw = "";
  constructor(
    readonly columns: number,
    public rows: number,
    private readonly terminal: Terminal,
  ) {
    super();
  }
  write = (chunk: string): boolean => {
    this.raw += chunk;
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
const ANSWER = [
  "The slow part is `src/cart.js:4`. The prices come from src/prices.ts:2.",
  "",
  "- the plan: README.md",
  "- the page: report.html",
  "- not there: src/gone.js",
  "- a script: tools/run.sh",
  "- the web: https://example.com/docs/cart",
].join("\n");

const cleanups: (() => void)[] = [];
let shop = "";
let log = "";
beforeEach(() => {
  shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-app-click-")));
  for (const folder of ["src", "tools", "bin", ".omega"]) mkdirSync(path.join(shop, folder));
  for (const name of ["src/cart.js", "src/prices.ts", "README.md", "report.html", "tools/run.sh"])
    writeFileSync(path.join(shop, name), "one\ntwo\n");
  log = path.join(shop, "opened.txt");
  writeFileSync(log, "");
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  lookForFilesIn(undefined);
  rmSync(shop, { recursive: true, force: true });
});

/** Programs of this computer that only write down what they were given. */
function programs(...names: readonly string[]): string {
  const bin = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-app-programs-")));
  cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
  for (const name of names) {
    writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\nprintf '%s' "${name}" >> "${log}"\nprintf ' %s' "$@" >> "${log}"\necho >> "${log}"\n`,
    );
    chmodSync(path.join(bin, name), 0o755);
  }
  return bin;
}
const opened = (): string[] =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.replaceAll(shop, "…"));

async function openChat(
  env: NodeJS.ProcessEnv,
  more: {
    readonly columns?: number;
    readonly rows?: number;
    readonly decide?: (id: string, decision: string) => void;
    /** An answer that is there with the first picture, as in a chat that is opened again. */
    readonly before?: string;
    /** The box is not at the bottom: the terminal scrolls the chat. */
    readonly isOrdinary?: boolean;
  } = {},
) {
  const { columns = 100, rows = 30, decide, before, isOrdinary = false } = more;
  const terminal = new Terminal({
    cols: columns,
    rows,
    scrollback: 1000,
    allowProposedApi: true,
    convertEol: true,
  });
  terminal.write("\u001B[?1049h\u001B[H");
  const stdout = new TerminalStdout(columns, rows, terminal);
  const stdin = new KeyStdin();
  const copied: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(given) {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
      if (before !== undefined) given.onMessage({ id: "before", role: "assistant", text: before });
    },
    stop() {
      handlers = undefined;
    },
    submit() {},
    interrupt() {},
    resolveApproval(id, decision) {
      decide?.(id, String(decision));
    },
  };
  const instance = inkRender(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      {...(isOrdinary ? {} : { fullscreen: true })}
      workspaceRoot={shop}
      env={{
        HOME: shop,
        OMEGA_HOME: path.join(shop, ".omega"),
        TERM_PROGRAM: "Apple_Terminal",
        DISPLAY: ":0",
        ...env,
      }}
      copyToClipboard={(text) => {
        copied.push(text);
        return "clipboard";
      }}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  const leave = (): void => {
    instance.unmount();
    instance.cleanup();
  };
  cleanups.push(() => {
    leave();
    terminal.dispose();
  });
  const screen = (): string[] => {
    const buffer = terminal.buffer.active;
    return Array.from(
      { length: rows },
      (_, y) => buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? "",
    );
  };
  const seen = (text: string | RegExp): Promise<void> =>
    vi.waitFor(
      () =>
        expect(screen().join("\n")).toMatch(
          text instanceof RegExp
            ? text
            : new RegExp(text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
        ),
      { timeout: 8_000 },
    );
  await seen(before === undefined ? "What should we do?" : "docs/cart");
  const place = (text: string): { readonly col: number; readonly row: number } => {
    const found = screen();
    const row = found.map((line) => line.includes(text)).lastIndexOf(true);
    expect(row, `${text}\n${found.join("\n")}`).toBeGreaterThanOrEqual(0);
    return { row: row + 1, col: found[row]!.indexOf(text) + 2 };
  };
  const type = async (...events: string[]): Promise<void> => {
    for (const event of events) {
      stdin.type(event);
      await pause(20);
    }
    await pause(80);
  };
  const click = async (text: string): Promise<void> => {
    const { col, row } = place(text);
    await type(`\u001B[<0;${col};${row}M`, `\u001B[<0;${col};${row}m`);
  };
  const say = async (id: string, text: string, end: string): Promise<void> => {
    handlers!.onMessage({ id, role: "assistant", text });
    await seen(end);
    await pause(60);
  };
  const wheelUp = (): void => stdin.type("\u001B[<64;5;5M");
  return {
    screen,
    seen,
    place,
    type,
    click,
    say,
    wheelUp,
    copied,
    stdout,
    leave,
    handlers: () => handlers!,
  };
}

const describeHere = describe.skipIf(process.platform === "win32");
/** What shows a page here. */
const OPENS = process.platform === "darwin" ? "open" : "xdg-open";

describeHere("a click on a blue name, with the message box at the bottom", () => {
  it("opens code at its line in the known editor, and says so in the message box alone", async () => {
    const chat = await openChat({
      PATH: `${programs("cursor", OPENS)}:/usr/bin:/bin`,
      VISUAL: "cursor --wait",
    });
    await chat.say("a1", ANSWER, "docs/cart");
    await chat.click("src/cart.js:4");
    await chat.seen("Opened src/cart.js, line 4, in Cursor");
    expect(opened()).toEqual(["cursor -g …/src/cart.js:4"]);
    expect(chat.screen().filter((row) => row.includes("Opened"))).toHaveLength(1);
    expect(chat.screen().join("\n")).toContain("Opened src/cart.js, line 4, in Cursor");
    await chat.click("src/prices.ts:2");
    await vi.waitFor(() => expect(opened()).toHaveLength(2));
    await chat.click("README.md");
    await vi.waitFor(() => expect(opened()).toHaveLength(3));
    expect(opened().slice(1)).toEqual(["cursor -g …/src/prices.ts:2", "cursor -g …/README.md"]);
    // Not there, so not blue, and beside a name.
    for (const word of ["src/gone.js", "the plan"]) await chat.click(word);
    expect(opened()).toHaveLength(3);
    // Nothing that only Omega reads reaches the terminal, and the note goes again.
    expect(chat.stdout.raw).not.toMatch(/omega-file:.*\u0007/u);
    expect(chat.copied).toEqual([]);
  });

  it("gives the terminal none of Omega's own addresses, from the first picture to the last, at every change of the box and the size", async () => {
    const own = /omega-file/u;
    const chat = await openChat(
      { PATH: programs("cursor", OPENS), VISUAL: "cursor", TERM_PROGRAM: "iTerm.app" },
      { before: ANSWER },
    );
    expect(chat.stdout.raw).toContain(`cursor://file${shop}/README.md`);
    await chat.click("README.md");
    await vi.waitFor(() => expect(opened()).toEqual(["cursor -g …/README.md"]));
    await chat.type("/links", "\r");
    await chat.seen("/links copy 1");
    expect(chat.stdout.raw).not.toMatch(own);
    // The window gets another height: the picture on the way there is drawn before the chat knows of it.
    chat.stdout.rows = 28;
    chat.stdout.emit("resize");
    await pause(120);
    chat.stdout.rows = 30;
    chat.stdout.emit("resize");
    await pause(120);
    expect(chat.stdout.raw).not.toMatch(own);
    const upTo = chat.stdout.raw.length;
    await chat.type("/message-box off", "\r");
    await vi.waitFor(() =>
      expect(chat.stdout.raw.slice(upTo)).toMatch(/\?1049l[\s\S]*links copy 1/u),
    );
    await pause(100);
    expect(chat.stdout.raw.slice(upTo)).toMatch(
      new RegExp(`cursor://file${shop}/src/cart\\.js:4\\u0007Open`, "u"),
    );
    await chat.type("/message-box on", "\r");
    await chat.seen("stays at the bottom now");
    await pause(100);
    await chat.click("Open · /links copy 1");
    await vi.waitFor(() => expect(opened()).toHaveLength(2));
    chat.leave();
    await pause(50);
    expect(chat.stdout.raw).not.toMatch(own);
  });

  it("the rows of /links open the same files when the mouse comes to the chat, whenever they were listed", async () => {
    const chat = await openChat(
      { PATH: programs("cursor", OPENS), VISUAL: "cursor" },
      { before: ANSWER, isOrdinary: true },
    );
    await chat.type("/links", "\r");
    // This terminal opens nothing, so the path stands there.
    await chat.seen(`${shop}/src/cart.js`);
    await chat.type("/message-box on", "\r");
    await chat.seen("src/cart.js:4 · Open");
    await chat.click("Open · /links copy 1");
    await chat.seen("Opened src/cart.js, line 4, in Cursor");
    expect(opened()).toEqual(["cursor -g …/src/cart.js:4"]);
    expect(chat.stdout.raw).not.toMatch(/omega-file/u);
  });

  it("/links open hands every kind of file to `code` and asks nothing, as it always did", async () => {
    for (const name of ["main.zig", "go.mod", "data.csv"])
      writeFileSync(path.join(shop, name), "x");
    const chat = await openChat({ PATH: programs("code", OPENS) });
    await chat.say(
      "a1",
      "See main.zig:3, go.mod:1, data.csv:2 and report.html there.",
      "report.html",
    );
    for (const at of [1, 2, 3, 4]) {
      await chat.type(`/links open ${at}`, "\r");
      await vi.waitFor(() => expect(opened()).toHaveLength(at));
    }
    expect(opened()).toEqual(
      ["main.zig:3", "go.mod:1", "data.csv:2", "report.html"].map((name) => `code -g …/${name}`),
    );
    await chat.seen("Opened report.html in VS Code");
    expect(chat.screen().join("\n")).not.toContain("Where should your code open?");
  });

  it('"Open it" in the list of files asks where code opens, and then opens the file', {
    timeout: 20_000,
  }, async () => {
    writeFileSync(path.join(shop, "src/cart.js"), "one\n".repeat(10));
    const chat = await openChat({ PATH: programs("cursor", OPENS) });
    await chat.say("a1", "The slow part is src/cart.js:4.", "slow part");
    const DOWN = "\u001B[B";
    await chat.type(DOWN);
    await chat.seen("Files of this chat");
    for (
      let step = 0;
      step < 8 && !/❯ Files of this chat/u.test(chat.screen().join("\n"));
      step += 1
    )
      await chat.type(DOWN);
    await chat.type("\r");
    await chat.seen(/❯ src\/cart\.js/u);
    // The file itself stands there first, and Enter shows what one can do with it.
    await chat.type("\r");
    await chat.seen(/src\/cart\.js {3}10 lines/u);
    await pause(320);
    await chat.type("\r");
    await chat.seen("❯ Open it");
    await pause(320);
    await chat.type("\r");
    await chat.seen("Where should your code open?");
    await pause(320);
    await chat.type(DOWN, "\r");
    await chat.seen("Opened src/cart.js, line 4, in Cursor");
    expect(opened()).toEqual(["cursor -g …/src/cart.js:4"]);
  });

  it("says in a low window, too, that it opened, and leaves the level and the context there", async () => {
    const long = "src/PaymentMethodSelectorWithAddress.tsx";
    writeFileSync(path.join(shop, long), "x");
    const chat = await openChat(
      { PATH: programs("cursor", OPENS), VISUAL: "cursor" },
      { columns: 60, rows: 20 },
    );
    await chat.say("a1", `Look at ${long}:128 there.`, "Look at");
    const before = chat.screen().at(-1)!;
    await chat.click("PaymentMethod");
    await vi.waitFor(() => expect(opened()).toHaveLength(1));
    await chat.seen("Opened");
    expect(chat.screen().at(-1)).toBe(before);
  });

  it("asks once where code opens, only for what is here, and then opens the file that was clicked", async () => {
    const chat = await openChat({ PATH: `${programs("cursor", "nano", OPENS)}` });
    await chat.say("a1", ANSWER, "docs/cart");
    await chat.click("src/cart.js:4");
    await chat.seen("Where should your code open?");
    const asked = chat.screen().join("\n");
    expect(asked).toMatch(
      /❯ Read it here\s[\s\S]*Cursor\s[\s\S]*nano, in this window\s[\s\S]*None of these/u,
    );
    expect(asked).not.toMatch(/VS Code|Zed|Windsurf|vim/u);
    await pause(320);
    await chat.type("\u001B[B", "\r");
    await chat.seen("Opened src/cart.js, line 4, in Cursor");
    expect(opened()).toEqual(["cursor -g …/src/cart.js:4"]);
    expect(chat.screen().join("\n")).not.toContain("Where should your code open?");
    // The choice is kept, and nobody is asked again.
    expect(
      JSON.parse(readFileSync(path.join(shop, ".omega/tui-preferences.json"), "utf8")),
    ).toMatchObject({ editor: "cursor" });
    await chat.click("tools/run.sh");
    await vi.waitFor(() => expect(opened()).toHaveLength(2));
    expect(opened()[1]).toBe("cursor -g …/tools/run.sh");
  });

  it("one Enter at that question shows the file on Omega's own page, at its line, and Esc leads back to the chat", async () => {
    writeFileSync(
      path.join(shop, "src/cart.js"),
      Array.from({ length: 80 }, (_, at) => `const row${at + 1} = ${at + 1};\n`).join(""),
    );
    // An editor of this window is here, and also one that the environment does not name.
    const chat = await openChat({ PATH: programs("vim", "nano", OPENS) });
    await chat.say("a1", ANSWER.replace("src/cart.js:4", "src/cart.js:40"), "docs/cart");
    await chat.click("src/cart.js:40");
    await chat.seen("Where should your code open?");
    await pause(320);
    await chat.type("\r");
    await chat.seen(/src\/cart\.js|cart\.js {3}80 lines/u);
    await chat.seen("const row40 = 40;");
    expect(opened()).toEqual([]);
    expect(
      JSON.parse(readFileSync(path.join(shop, ".omega/tui-preferences.json"), "utf8")),
    ).toMatchObject({ editor: "here" });
    await chat.type("\u001B");
    await chat.seen("What should we do?");
    expect(chat.screen().join("\n")).not.toContain("const row40 = 40;");
    expect(chat.screen().join("\n")).not.toContain("Files of this chat");
    // Nobody is asked again, a script is read and not started, and the next one opens at once.
    await chat.click("tools/run.sh");
    await chat.seen(/run\.sh {3}2 lines/u);
    expect(opened()).toEqual([]);
  });

  it("reads here also where the environment names an editor, once that was chosen", async () => {
    const chat = await openChat({ PATH: programs("vim", OPENS), VISUAL: "vim" });
    await chat.say("a1", ANSWER, "docs/cart");
    await chat.type("/editor here", "\r");
    await chat.seen("Files open here now, to be read");
    await chat.click("src/cart.js:4");
    await chat.seen(/cart\.js {3}2 lines/u);
    expect(opened()).toEqual([]);
  });

  it("an Enter that was on its way chooses nothing, a message goes on into the box, and Esc opens nothing later", async () => {
    const chat = await openChat({ PATH: `${programs("cursor", OPENS)}` });
    await chat.say("a1", ANSWER, "docs/cart");
    const { col, row } = chat.place("src/cart.js:4");
    await chat.type(`\u001B[<0;${col};${row}M`);
    // The button comes up, and Enter is there before the question can have been read.
    await chat.type(`\u001B[<0;${col};${row}m`, "\r");
    await chat.seen("Where should your code open?");
    expect(opened()).toEqual([]);
    await pause(300);
    await chat.type("\u001B");
    await vi.waitFor(() =>
      expect(chat.screen().join("\n")).not.toContain("Where should your code open?"),
    );
    await chat.click("src/cart.js:4");
    await chat.seen("Where should your code open?");
    await chat.type("so");
    await chat.seen(/You {2,}so/u);
    expect(opened()).toEqual([]);
    expect(chat.screen().join("\n")).not.toContain("Where should your code open?");
  });

  it("two quick clicks open the question once, and nothing of the second one is typed anywhere", async () => {
    const chat = await openChat({ PATH: `${programs("cursor", OPENS)}` });
    await chat.say("a1", ANSWER, "docs/cart");
    const { col, row } = chat.place("src/cart.js:4");
    const [down, up] = [`\u001B[<0;${col};${row}M`, `\u001B[<0;${col};${row}m`];
    await chat.type(down, up, down, up);
    await chat.seen("Where should your code open?");
    await pause(320);
    expect(chat.screen().join("\n")).not.toMatch(/<0;/u);
    await chat.type("\u001B");
    await vi.waitFor(() => expect(chat.screen().join("\n")).toContain("What should we do?"));
    expect(chat.screen().join("\n")).not.toMatch(/<0;|\[<|0;\d+;\d+[Mm]/u);
    expect(opened()).toEqual([]);
  });

  it("still opens a name after the chat was scrolled, and a drag over a name only marks it", {
    timeout: 20_000,
  }, async () => {
    const chat = await openChat({ PATH: `${programs("cursor", OPENS)}`, VISUAL: "cursor" });
    await chat.say("a1", ANSWER, "docs/cart");
    await chat.say(
      "a2",
      Array.from({ length: 60 }, (_, at) => `Row ${at + 1}.`).join("\n\n"),
      "Row 60.",
    );
    // To the very top: one report of the wheel is one row.
    for (let report = 0; report < 180; report += 1) {
      chat.wheelUp();
      await pause(12);
    }
    await chat.seen("src/cart.js:4");
    await chat.click("src/prices.ts:2");
    await vi.waitFor(() => expect(opened()).toEqual(["cursor -g …/src/prices.ts:2"]));
    await pause(450);
    const { col, row } = chat.place("src/cart.js:4");
    await chat.type(
      `\u001B[<0;${col - 1};${row}M`,
      `\u001B[<32;${col + 5};${row}M`,
      `\u001B[<32;${col + 9};${row}M`,
      `\u001B[<0;${col + 9};${row}m`,
    );
    expect(chat.copied).toEqual(["src/cart.js"]);
    expect(opened()).toHaveLength(1);
  });

  it("opens the name that stood under the button when it went down, while an answer arrives and pushes the chat up", async () => {
    const chat = await openChat(
      { PATH: `${programs("cursor", OPENS)}`, VISUAL: "cursor" },
      { rows: 24 },
    );
    await chat.say("a1", ANSWER, "docs/cart");
    chat.handlers().onStatus({ busy: true, statusLabel: "working" });
    const write = async (from: number, to: number): Promise<void> => {
      for (let at = from; at < to; at += 1) {
        chat.handlers().onStreamDelta(`Line ${at}.\n\n`);
        await pause(12);
      }
    };
    await write(0, 2);
    await chat.seen("Line 1.");
    await pause(150);
    const { col, row } = chat.place("tools/run.sh");
    await chat.type(`\u001B[<0;${col};${row}M`);
    // Four rows more: while the button is down nothing moves under it.
    await write(2, 4);
    await pause(150);
    expect(chat.place("tools/run.sh").row).toBe(row);
    await chat.type(`\u001B[<0;${col};${row}m`);
    await vi.waitFor(() => expect(opened()).toEqual(["cursor -g …/tools/run.sh"]));
    await chat.seen("Line 3.");
    // Again without a pause between looking and clicking, in a chat that goes on moving. What was lit is what opens.
    let isWriting = true;
    const writes = (async () => {
      for (let at = 4; isWriting; at += 1) await write(at, at + 1);
    })();
    for (let round = 0; round < 4; round += 1) {
      chat.wheelUp();
      await pause(60);
    }
    await pause(200);
    await chat.click("src/prices.ts:2");
    await vi.waitFor(() => expect(opened()).toHaveLength(2));
    isWriting = false;
    await writes;
    expect(opened()[1]).toBe("cursor -g …/src/prices.ts:2");
  });

  it("does not give the window to vim while Omega works: it says so, and the path is copied", {
    timeout: 15_000,
  }, async () => {
    const chat = await openChat({ PATH: programs("vim", OPENS), VISUAL: "vim" });
    await chat.say("a1", ANSWER, "docs/cart");
    chat.handlers().onStatus({ busy: true, statusLabel: "working" });
    await pause(80);
    await chat.click("src/cart.js:4");
    await chat.seen(
      /Not opened: (?:vim needs this window, and )?Omega still works\. The path is copied/u,
    );
    expect(opened()).toEqual([]);
    expect(chat.copied).toEqual([path.join(shop, "src/cart.js")]);
  });

  it("opens nothing while Omega asks something, and answers nothing", async () => {
    const decided: string[] = [];
    const chat = await openChat(
      { PATH: `${programs("cursor", OPENS)}`, VISUAL: "cursor" },
      { decide: (id, decision) => decided.push(`${id} ${decision}`) },
    );
    await chat.say("a1", ANSWER, "docs/cart");
    chat.handlers().onStatus({ busy: true, statusLabel: "working" });
    chat
      .handlers()
      .onApproval({ id: "ask-1", command: "npm install", risk: "high", factor: "network" });
    await chat.seen("npm install");
    await pause(900); // the card takes keys only after it could be read
    const before = chat
      .screen()
      .slice(chat.place("Omega wants").row - 1)
      .map((line) => line.replace(/waiting \d+s/u, ""));
    await chat.click("docs/cart");
    await chat.click("npm install");
    await pause(100);
    expect(
      chat
        .screen()
        .slice(chat.place("Omega wants").row - 1)
        .map((line) => line.replace(/waiting \d+s/u, "")),
    ).toEqual(before);
    expect(opened()).toEqual([]);
    expect(decided).toEqual([]);
    expect(chat.screen().join("\n")).not.toContain("Where should your code open?");
  });

  it("/editor asks the same question, says what was chosen in the message box, and takes a name at once", async () => {
    const chat = await openChat({ PATH: `${programs("cursor", "nano", OPENS)}` });
    await chat.type("/editor", "\r");
    await chat.seen("Where should your code open?");
    await pause(320);
    await chat.type("\u001B[B", "\u001B[B", "\r");
    await chat.seen("Your code opens in nano now");
    expect(opened()).toEqual([]);
    await chat.type("/editor cursor", "\r");
    await chat.seen("Your code opens in Cursor now");
    await chat.type("/editor here", "\r");
    await chat.seen("Files open here now, to be read");
    await chat.type("/editor emacs", "\r");
    await chat.seen("/editor shows those on this computer");
  });

  it("in the chat that the terminal scrolls /editor here says what is true there, and /links open shows the file", async () => {
    const chat = await openChat(
      { PATH: programs("vim", "code", OPENS), VISUAL: "vim" },
      { before: ANSWER, isOrdinary: true },
    );
    await chat.type("/editor here", "\r");
    await chat.seen("/links open 1 shows the first file here now, to be read");
    await chat.type("/links open 1", "\r");
    await chat.seen(/cart\.js {3}2 lines/u);
    expect(opened()).toEqual([]);
  });
});

describeHere("a click into the message box", () => {
  const PASTE = Array.from({ length: 12 }, (_, n) => `row ${n + 1}`).join("\n");

  it("puts the cursor there, in the second row of a message and beside a folded paste, and what is typed lands there", async () => {
    const chat = await openChat({});
    await chat.type("first words", "\n", "second words ", `\u001B[200~${PASTE}\u001B[201~`);
    await chat.seen("12 pasted lines");
    const at = async (text: string, cells = 0): Promise<void> => {
      const { col, row } = chat.place(text);
      await chat.type(`\u001B[<0;${col - 1 + cells};${row}M`, `\u001B[<0;${col - 1 + cells};${row}m`);
    };
    await at("second words", 7);
    await chat.type("X");
    await chat.seen("second Xwords");
    await at("first words", 6);
    await chat.type("Y");
    await chat.seen("first Ywords");
    await at("12 pasted lines", 3); // the nearer side of it is its begin
    await chat.type("Z");
    await chat.seen(/second Xwords Z.?12 pasted lines/u);
    await at("first Ywords", 40); // right of the text: the end of that row
    await chat.type("!");
    await chat.seen("first Ywords!");
  });

  it("is no text, and one in the chat above moves nothing", async () => {
    const chat = await openChat({});
    await chat.say("a1", "An answer without names.", "without names");
    await chat.type("some words");
    await chat.click("An answer");
    await chat.type("!");
    await chat.seen("some words!");
  });
});
