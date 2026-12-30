import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestChatConfirmation } from "./approval-gate.js";
import { lineModeTrustAnswerReader, runLineModeTrustCard } from "./directory-trust-line-card.js";
import { createChatBufferedLineQueueController, lineSource } from "./input-source.js";
import { attachPasteInput, readTypedAnswer } from "./pasted-input.js";
import { createChatInputCoordinator } from "./terminal-io.js";

/** Bytes as one read, or a pause in milliseconds. */
type Step = string | number;
interface Card {
  readonly send: (...steps: Step[]) => Promise<void>;
  readonly open: () => Promise<void>;
  readonly output: () => string;
  /** Undefined while the question is open, then whether it was answered with yes. */
  readonly accepted: () => boolean | undefined;
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  vi.restoreAllMocks();
});
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function terminal() {
  const tty = Object.assign(new PassThrough(), { isTTY: true });
  const screen = Object.assign(new PassThrough(), { isTTY: true });
  let output = "";
  screen.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  vi.spyOn(process, "stdin", "get").mockReturnValue(tty as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(screen as unknown as typeof process.stdout);
  const send = async (...steps: Step[]): Promise<void> => {
    for (const step of steps) {
      if (typeof step === "number") await pause(step);
      else tty.write(step);
    }
  };
  return { send, output: () => output, print: (text: string) => void screen.write(text) };
}

function approval(): Card {
  const { send, output } = terminal();
  const coordinator = createChatInputCoordinator({
    isTty: true,
    color: false,
    stdout: { write: () => true },
  });
  const queue = createChatBufferedLineQueueController();
  const source = lineSource(coordinator.promptIo, [], {
    multiline: false,
    bufferedLineQueue: queue,
    deferBufferedLines: true,
    onPhysicalSubmission: coordinator.stampPhysicalSubmission,
  });
  coordinator.setActiveIterator(source[Symbol.asyncIterator](), queue.dequeue);
  void coordinator.activeLineIterable()[Symbol.asyncIterator]().next();
  cleanup.push(() => coordinator.close());
  let accepted: boolean | undefined;
  return {
    send,
    output,
    accepted: () => accepted,
    open: async () => {
      const request = { command: "inert label", risk: "high" as const };
      void requestChatConfirmation(coordinator.promptIo, true, request).then((answer) => {
        accepted = answer;
      });
      await pause(20);
    },
  };
}

function trust(): Card {
  const { send, output, print } = terminal();
  const root = mkdtempSync(join(tmpdir(), "omega-paste-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  let accepted: boolean | undefined;
  return {
    send,
    output,
    accepted: () => accepted,
    open: async () => {
      const readAnswer = lineModeTrustAnswerReader({}, print);
      const env = { OMEGA_HOME: join(root, "home") };
      void runLineModeTrustCard({ workspaceRoot: root, env, write: print, readAnswer }).then(
        (decision) => {
          accepted = decision === "trusted";
        },
      );
      await pause(20);
    },
  };
}

it("hands on the whole of a paste that comes right after a stop, so that nothing of it is lost", async () => {
  vi.spyOn(process, "kill").mockImplementation(() => {
    setImmediate(() => process.emit("SIGCONT"));
    return true;
  });
  const { send } = terminal();
  const readline = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  cleanup.push(() => readline.close());
  const refused: string[] = [];
  attachPasteInput(readline, {
    openQuestion: () => refused,
    onPaste: () => {},
    onRefused: (text) => void refused.push(text),
  });
  await send("\u001a", 50, "\u001b[200~first line\rsecond line\r", 300, "last line\r\u001b[201~", 300);
  expect(refused).toEqual(["first line\nsecond line\nlast line"]);
});

it("takes the next message whole when the question ends right after a stop, by itself", async () => {
  const { send } = terminal();
  const readline = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  cleanup.push(() => readline.close());
  let open: object | undefined = {};
  const lines: string[] = [];
  readline.on("line", (line) => lines.push(line));
  attachPasteInput(readline, { openQuestion: () => open, onPaste: () => {}, onRefused: () => {} });
  process.emit("SIGCONT"); // its time ran out while the program was stopped
  open = undefined;
  await send("go on\r", 50);
  expect(lines).toEqual(["go on"]);
});

const ESC = "\u001b";
const START = `${ESC}[200~`;
const END = `${ESC}[201~`;

describe.each([
  { card: "approval", yes: "o", start: approval },
  { card: "folder trust", yes: "trust", start: trust },
])("pasted input at the $card question", ({ yes, start }) => {
  /** The question is still open, and typing an answer works. */
  const stillAnswerable = async (card: Card): Promise<void> => {
    expect(card.accepted()).toBeUndefined();
    await card.send(`${yes}\r`);
    await vi.waitFor(() => expect(card.accepted()).toBe(true));
  };
  const releaseCode = (card: Card): string =>
    [...card.output().matchAll(/type (\d{4}) and press Enter/g)].at(-1)![1]!;

  it.each<[string, Step[]]>([
    ["with colors", [`${yes}\r${ESC}[31mfoo${ESC}[0m\rbar\r`]],
    ["after a cursor key", [`${ESC}[C${yes}\rfoo\r`]],
    ["with its first line in a read of its own", [`${yes}\r`, 5, "foo\rbar\r"]],
    ["in one read per line", [`${yes}\r`, 30, "foo\r", 30, `${yes}\r`]],
    ["with markers", [`${START}${yes}\rfoo\r${END}`]],
    ["with its end marker split across reads", [`${START}foo\r${yes}\r${ESC}[20`, 30, "1~"]],
    ["with more input right behind its end marker", [`${START}foo\r${END}${yes}\r`]],
  ])("refuses a block %s", async (_name, steps) => {
    const card = start();
    await card.open();
    await card.send(...steps, 300);
    expect(card.output()).toContain("Pasted lines are not used as an answer");
    await stillAnswerable(card);
  });

  it("refuses the rest of a paste that went silent before its end marker", async () => {
    const card = start();
    await card.open();
    await card.send(`${START}foo\rbar\r`, 2_300, `${yes}\rbaz\r${END}`, 300);
    await stillAnswerable(card);
  }, 10_000);

  it("refuses a paste that began before the question opened", async () => {
    const card = start();
    await card.send(`${START}foo\r`);
    await card.open();
    await card.send(`${yes}\r`, 30, `${yes}\r${END}`, 300);
    await stillAnswerable(card);
  });

  it("can be answered with a code from the screen when the end marker never arrives", async () => {
    const card = start();
    await card.open();
    await card.send(`${START}foo\r${yes}\r`, 2_300);
    await card.send(`${yes}\r`, 200); // still the paste, as far as anyone can tell
    expect(card.accepted()).toBeUndefined();
    const first = releaseCode(card);
    await card.send(`${first}\r${yes}\r`, 200); // the code only counts on its own
    expect(card.accepted()).toBeUndefined();
    const code = releaseCode(card);
    for (const digit of code) await card.send(digit, 120);
    await card.send("\r", 200);
    expect(card.output()).toContain("You can answer now.");
    await stillAnswerable(card);
  }, 10_000);

  /** As a shell does: Ctrl-Z stops the process, and `fg` lets it go on. */
  const stopsAndGoesOn = (): void => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      setImmediate(() => process.emit("SIGCONT"));
      return true;
    });
  };

  it("takes no key that waited in the terminal for a stop that no Ctrl-Z announced", async () => {
    const card = start();
    await card.open();
    // `bg`: the process runs again behind the shell, is stopped when it reads, and `fg` comes much later.
    process.emit("SIGCONT");
    await card.send(400, `${yes}\r`);
    process.nextTick(() => process.emit("SIGCONT")); // Node reads first and tells the signal then
    await pause(400);
    expect(card.accepted()).toBeUndefined();
    await stillAnswerable(card);
  });

  it("begins a new answer after a stop, without what was typed before it", async () => {
    stopsAndGoesOn();
    const card = start();
    await card.open();
    await card.send(yes[0]!, 30, "\u001a", 400);
    await stillAnswerable(card);
  });

  it("refuses a paste that comes right after a stop", async () => {
    stopsAndGoesOn();
    const card = start();
    await card.open();
    await card.send("\u001a", 100, `${START}first line\r${yes}\r`, 300, `${yes}\rlast line\r${END}`, 300);
    expect(card.output().match(/Pasted lines are not used as an answer/gu)).toHaveLength(1);
    await stillAnswerable(card);
  });

  it("takes no rest of a paste that nothing marks, when it began right after a stop", async () => {
    const card = start();
    await card.open();
    process.emit("SIGCONT");
    const until = performance.now() + 340;
    while (performance.now() < until) await card.send(`${yes}\r`, 40);
    await pause(300);
    expect(card.accepted()).toBeUndefined();
    await stillAnswerable(card);
  });

  it("takes no key right after a stop, also when it comes a little later over a slow line", async () => {
    stopsAndGoesOn();
    const card = start();
    await card.open();
    await card.send("\u001a", 100, yes, 60, "\r", 400);
    expect(card.output()).toContain("Please answer again");
    await stillAnswerable(card);
  });

  it("takes a typed answer at once, after cursor keys and split key sequences too", async () => {
    const card = start();
    await card.open();
    await card.send(`${ESC}[C`, 30, ESC, 5, "[D", 30, `${ESC}OP`, 30);
    for (const key of yes) await card.send(key, 30);
    const enter = performance.now();
    await card.send("\r");
    await vi.waitFor(() => expect(card.accepted()).toBe(true), { interval: 5 });
    expect(performance.now() - enter).toBeLessThan(500);
    expect(card.output()).not.toContain("Pasted lines");
  });
});

it("refuses the rest of an unmarked block when a question opens in the middle of it", async () => {
  const card = approval();
  await card.send("first line\r");
  await card.open();
  await card.send("o\r", 300);
  expect(card.accepted()).toBeUndefined();
  await card.send("o\r");
  await vi.waitFor(() => expect(card.accepted()).toBe(true));
});

describe("a question that comes up while the chat starts", () => {
  const ask = () => {
    const { send, output, print } = terminal();
    Object.assign(process.stdin, { setRawMode: () => process.stdin });
    let answer: string | undefined | null = null;
    return {
      send,
      output,
      answer: () => answer,
      open: () =>
        void lineModeTrustAnswerReader({}, print, { freshOnly: true })("Start it? [y/N] ").then(
          (line) => {
            answer = line;
          },
        ),
    };
  };
  it.each([
    ["a line with its Enter", ["y\n"]],
    ["a line key by key", ["y", "\r"]],
    ["a line, and the start of the next", ["y\r", "y"]],
  ])("is answered only by what is typed after it is shown: %s", async (_what, early) => {
    const card = ask();
    await card.send(...early);
    card.open();
    await vi.waitFor(() => expect(card.output()).toContain("Start it? [y/N] "));
    await pause(300);
    expect(card.answer()).toBeNull();
    expect(card.output()).not.toContain("[y/N] y");
    await card.send("n\r");
    await vi.waitFor(() => expect(card.answer()).toBe("n"));
  });

  it("is not answered when Ctrl-C was pressed before it", async () => {
    const card = ask();
    await card.send("\u0003");
    card.open();
    await vi.waitFor(() => expect(card.answer()).toBeUndefined());
    expect(card.output()).not.toContain("Start it?");
  });
});

describe("readTypedAnswer, for a question outside the chat", () => {
  const QUESTION = "Three rows\nof text.\nWrite it? [y/N] ";
  const IGNORED = "Pasted input was ignored. Type your answer and press Enter.";
  function ask(early?: string) {
    let isRaw = false;
    const tty = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: (mode: boolean) => ((isRaw = mode), tty),
    });
    Object.defineProperty(tty, "isRaw", { get: () => isRaw });
    const screen = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    let output = "";
    screen.on("data", (chunk: Buffer) => (output += chunk.toString()));
    vi.spyOn(process, "stdin", "get").mockReturnValue(tty as unknown as typeof process.stdin);
    vi.spyOn(process, "stdout", "get").mockReturnValue(screen as unknown as typeof process.stdout);
    if (early !== undefined) tty.write(early);
    let settled: string | undefined;
    const done = readTypedAnswer(QUESTION).then(
      (line) => void (settled = `answered ${line}`),
      (error: Error) => void (settled = `${error.name}: ${error.message}`),
    );
    return {
      done,
      settled: () => settled,
      output: () => output,
      isRaw: () => isRaw,
      asked: () => vi.waitFor(() => expect(output).toContain("Write it? [y/N] "), 10_000),
      send: async (...steps: Step[]) => {
        for (const step of steps) typeof step === "number" ? await pause(step) : tty.write(step);
      },
    };
  }

  it("takes a typed answer, and leaves the terminal in line mode", async () => {
    const question = ask();
    await question.asked();
    expect(question.isRaw()).toBe(true);
    await question.send("y", 20, "e", 20, "s\r");
    await question.done;
    expect(question.settled()).toBe("answered yes");
    expect(question.output()).not.toContain("ignored");
    expect(question.isRaw()).toBe(false);
  });

  it.each<[string, Step[]]>([
    ["a block in one read", ["y\recho 1\r"]],
    ["a second line 30 ms after the first", ["y\r", 30, "echo 1\r"]],
    ["lines 60 ms apart with y as the last", ["a\r", 60, "y\r"]],
    ["a marked block", [`${START}y\recho 1\r${END}`]],
    ["one marked line", [`${START}y${END}`]],
    ["a typed y before a marked line", ["y", 20, `${START}es${END}`]],
  ])("stays open after %s, and says so", async (_name, steps) => {
    const question = ask();
    await question.asked();
    await question.send(...steps, 300);
    expect(question.settled()).toBeUndefined();
    expect(question.output()).toContain(IGNORED);
    await question.send("n\r");
    await question.done;
    expect(question.settled()).toBe("answered n"); // nothing of the paste is left in the line
  });

  it("does not take a line that was sent before the question", async () => {
    const question = ask("y\r");
    await question.asked();
    await question.send(250);
    expect(question.settled()).toBeUndefined();
    await question.send("n\r");
    await question.done;
    expect(question.settled()).toBe("answered n");
  });

  it.each([
    ["Ctrl+C", "\u0003"],
    ["Ctrl+D", "\u0004"],
  ])("ends with %s without an answer", async (name, key) => {
    const question = ask();
    await question.asked();
    await question.send(key);
    await question.done;
    expect(question.settled()).toBe(`NoTypedAnswerError: Aborted with ${name}`);
    expect(question.isRaw()).toBe(false);
  });

  it("keeps the way out on the screen when the end of a paste is lost, under a question of several rows", async () => {
    const question = ask();
    await question.asked();
    await question.send(`${START}y\recho`);
    await vi.waitFor(() => expect(question.output()).toContain("press Enter (it is not shown"), 5_000);
    const said = question.output().slice(question.output().indexOf("The end of the paste"));
    expect(said).not.toMatch(/\u001b\[\d*A/u); // the question is not written over it
    const code = /type (\d{4}) and press Enter/u.exec(said)![1]!;
    await question.send(`${code}\r`, 250, "n\r");
    await question.done;
    expect(question.settled()).toBe("answered n");
  }, 15_000);

  it("draws a key as dots", async () => {
    const question = ask();
    await question.asked();
    const key = `sk-ant-api03-${"Ab3dE5".repeat(8)}`;
    await question.send(key, 300);
    expect(question.output()).not.toContain("Ab3dE5Ab3"); // as in the chat: dots once eight signs of it are there
    await question.send("\r");
    await question.done;
    expect(question.settled()).toBe(`answered ${key}`);
    expect(question.output()).not.toContain("Ab3dE5Ab3");
  });
});
