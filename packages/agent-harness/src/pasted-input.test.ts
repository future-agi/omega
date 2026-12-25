import { PassThrough } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readTypedAnswer, typedNothingToStop } from "./pasted-input.js";

const START = "\u001b[200~";
const END = "\u001b[201~";
const IGNORED = "Pasted input was ignored. Type your answer and press Enter.";

afterEach(() => vi.restoreAllMocks());

/** A question on stand-ins for the process terminal. Numbers are pauses in milliseconds, strings are one read each. */
function ask(
  options: {
    readonly early?: string;
    readonly signal?: AbortSignal;
    readonly toFile?: boolean;
  } = {},
) {
  let raw = false;
  const setRawMode = (mode: boolean): PassThrough => {
    raw = mode;
    return tty;
  };
  const tty = Object.assign(new PassThrough(), { isTTY: true, setRawMode });
  Object.defineProperty(tty, "isRaw", { get: () => raw });
  const output = Object.assign(new PassThrough(), { isTTY: options.toFile !== true });
  const stdout = new PassThrough();
  let screen = "";
  output.on("data", (chunk: Buffer) => {
    screen += chunk.toString();
  });
  vi.spyOn(process, "stdin", "get").mockReturnValue(tty as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);
  if (options.early !== undefined) tty.write(options.early);
  let settled: string | undefined;
  const answer = readTypedAnswer("Write it? [y/N] ", {
    output,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  }).then(
    (line) => {
      settled = `answered ${line}`;
    },
    (error: Error) => {
      settled = `${error.name}: ${error.message}`;
    },
  );
  const send = async (...steps: (string | number)[]): Promise<void> => {
    for (const step of steps) {
      if (typeof step === "number") await pause(step);
      else tty.write(step);
    }
  };
  return {
    send,
    answer,
    end: () => tty.end(),
    raw: () => raw,
    settled: () => settled,
    screen: () => screen,
    stdout: () => String(stdout.read() ?? ""),
    asked: () => expect.poll(() => screen).toContain("Write it? [y/N] "),
  };
}

it("takes a typed answer, also one that comes with its Enter in one read", async () => {
  const typed = ask();
  await typed.asked();
  await typed.send("y\r");
  await typed.answer;
  expect(typed.settled()).toBe("answered y");
  expect(typed.screen()).not.toContain("ignored");
});

it.each([
  ["a block in one read", ["y\recho 1\r"]],
  ["a second line 30 ms after the first", ["y\r", 30, "echo 1\r"]],
  ["the same line twice, 30 ms apart", ["y\r", 30, "y\r"]],
  ["a slow block whose last line is y", ["a\rb", 40, "c", 80, "y\r"]],
  ["a marked block", [`${START}y\recho 1\r${END}`]],
  ["one marked line", [`${START}y${END}`]],
  ["a typed y before a marked line", ["y", 20, `${START}es${END}`]],
])("leaves the question open after %s, and says so", async (_name, steps) => {
  const pasted = ask();
  await pasted.asked();
  await pasted.send(...steps, 250);
  expect(pasted.settled()).toBeUndefined();
  expect(pasted.screen()).toContain(IGNORED);
  // Nothing of the paste, or typed before it, is left in the line.
  await pasted.send("n", 5, "\r");
  await pasted.answer;
  expect(pasted.settled()).toBe("answered n");
});

it("does not take a line sent before the question was shown", async () => {
  const early = ask({ early: "y\r" });
  await early.asked();
  await early.send(250);
  expect(early.settled()).toBeUndefined();
  expect(early.screen()).toContain(
    "A line sent before this question was ready is not taken as an answer.",
  );
  await early.send("n\r");
  await early.answer;
  expect(early.settled()).toBe("answered n");
});

it("knows the rest of a block that was still arriving when the wait for silence ended", async () => {
  const tty = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => tty });
  vi.spyOn(process, "stdin", "get").mockReturnValue(tty as unknown as typeof process.stdin);
  const waiting = typedNothingToStop(process.stdin, 60, true);
  const feed = setInterval(() => tty.write("line\r"), 20);
  await waiting; // it gives up after a second
  clearInterval(feed);
  const output = Object.assign(new PassThrough(), { isTTY: true });
  let screen = "";
  output.on("data", (chunk: Buffer) => {
    screen += chunk.toString();
  });
  const answer = readTypedAnswer("Write it? [y/N] ", { output });
  tty.write("y\r");
  await expect(Promise.race([answer, pause(400, "still open")])).resolves.toBe("still open");
  expect(screen).toContain("not taken as an answer");
  tty.write("n\r");
  await expect(answer).resolves.toBe("n");
});

it("ends each write so that masked output shows a typed key at once", async () => {
  const typed = ask();
  await typed.asked();
  await typed.send("a7");
  // Letters and digits at the very end of what was written are held back until something follows them.
  expect(typed.screen()).toMatch(/7\u000f$/);
  await typed.send("\r");
  await typed.answer;
  expect(typed.settled()).toBe("answered a7");
});

it.each([
  ["Ctrl+C", "\u0003"],
  ["Ctrl+D", "\u0004"],
])("ends with %s as readline does, also inside a paste that never ended", async (name, key) => {
  const plain = ask();
  await plain.asked();
  await plain.send(key);
  await plain.answer;
  expect(plain.settled()).toBe(`AbortError: Aborted with ${name}`);
  expect(plain.screen()).toMatch(/\n\u000f$/); // what follows starts on its own line
  vi.restoreAllMocks();
  const lost = ask();
  await lost.asked();
  await lost.send(`${START}y\recho`, 20, key);
  await lost.answer;
  expect(lost.settled()).toBe(`AbortError: Aborted with ${name}`);
});

it("says on the question's own output how to answer when the end of a paste is lost", async () => {
  const lost = ask();
  await lost.asked();
  await lost.send(`${START}y\recho`);
  await expect.poll(lost.screen, { timeout: 5_000 }).toContain("type ");
  await lost.send("y\r", 250);
  expect(lost.settled()).toBeUndefined();
  const code = [...lost.screen().matchAll(/type (\d{4}) and press Enter/g)].at(-1)![1]!;
  await lost.send(`${code}\r`, 250, "n\r");
  await lost.answer;
  expect(lost.settled()).toBe("answered n");
  expect(lost.stdout()).toBe("");
});

it.skipIf(process.platform === "win32")(
  "takes the answer after Ctrl-Z and fg, and asks for paste marks again",
  async () => {
    const typed = ask();
    const rawAtStop: boolean[] = [];
    const stopped = vi
      .spyOn(process, "kill")
      .mockImplementation(() => rawAtStop.push(typed.raw()) > 0);
    await typed.asked();
    await typed.send("\u001a");
    // The test is not the job in front of a terminal, so nothing but the process itself is stopped.
    expect(stopped).toHaveBeenCalledWith(process.pid, "SIGTSTP");
    expect(rawAtStop).toEqual([false]); // the shell gets the terminal as it was
    const before = typed.screen().length;
    process.emit("SIGCONT");
    expect(typed.raw()).toBe(true);
    expect(typed.screen().slice(before)).toContain("Write it? [y/N] ");
    await typed.send("n\r", 300);
    expect(typed.settled()).toBe("answered n");
  },
);

it.skipIf(process.platform === "win32")(
  "goes on when the system drops the stop of Ctrl-Z, and leaves a question that ended meanwhile alone",
  async () => {
    vi.spyOn(process, "kill").mockReturnValue(true);
    const typed = ask();
    await typed.asked();
    // Nothing stopped, so what is pasted at once must not come in line mode, which hands over its first line alone.
    await typed.send("\u001a");
    expect(typed.raw()).toBe(true);
    await typed.send("y\recho 1", 250);
    expect(typed.screen()).toContain(IGNORED);
    const stop = new AbortController();
    const withdrawn = ask({ signal: stop.signal });
    await withdrawn.asked();
    await withdrawn.send("\u001a");
    stop.abort();
    await withdrawn.answer;
    await withdrawn.send(50);
    expect(withdrawn.raw()).toBe(false);
    await typed.send("n\r");
    await typed.answer;
    expect(typed.settled()).toBe("answered n");
  },
);

it("sets the terminal up again after a stop from outside", async () => {
  const listeners = process.listenerCount("SIGCONT");
  const typed = ask();
  await typed.asked();
  const modes: boolean[] = [];
  const setRawMode = process.stdin.setRawMode;
  process.stdin.setRawMode = (mode) => {
    modes.push(mode);
    return setRawMode.call(process.stdin, mode);
  };
  const before = typed.screen().length;
  process.emit("SIGCONT");
  // Node skips a call that asks for the mode it believes the terminal has.
  expect(modes).toEqual([false, true]);
  expect(typed.screen().slice(before)).toContain("Write it? [y/N] ");
  await typed.send("n\r");
  await typed.answer;
  expect(process.listenerCount("SIGCONT")).toBe(listeners);
});

it("leaves the terminal alone after a stop from outside while something else has it in line mode", async () => {
  const typed = ask();
  await typed.asked();
  process.stdin.setRawMode(false); // as before an editor is opened
  const before = typed.screen().length;
  process.emit("SIGCONT");
  await typed.send(20);
  expect(typed.raw()).toBe(false);
  expect(typed.screen().slice(before)).toBe("");
  process.stdin.setRawMode(true);
  await typed.send("n\r");
  await typed.answer;
  expect(typed.settled()).toBe("answered n");
});

it("ends when the signal aborts", async () => {
  const stop = new AbortController();
  const waiting = ask({ signal: stop.signal });
  await waiting.asked();
  stop.abort();
  await waiting.answer;
  expect(waiting.settled()).toBe("AbortError: The operation was aborted");
});

describe("when the question goes to a file", () => {
  const question = "Write it? [y/N] ";

  it("leaves the line to the terminal and writes the question alone", async () => {
    const typed = ask({ toFile: true });
    await typed.asked();
    expect(typed.raw()).toBe(false); // the terminal echoes, edits, and ends the command on Ctrl-C
    await typed.send("y\n");
    await typed.answer;
    expect(typed.settled()).toBe("answered y");
    expect(typed.screen()).toBe(question);
    expect(typed.raw()).toBe(false);
  });

  it.each([
    ["a block in one read", ["y\necho 1\n"]],
    ["a second line 30 ms after the first", ["y\n", 30, "echo 1\n"]],
    ["a block whose last line has no Enter yet", ["y\n", 130, "echo 1"]],
    ["a line with more text in the same read", ["y\necho 1"]],
    ["lines that arrive 80 ms apart, with y as the last", ["a\n", 80, "b\n", 80, "y\n"]],
    // The terminal hands over text without its Enter only in raw mode, so the parts of a line arrive on their own.
    ["parts that arrive 80 ms apart, with y as the last", ["a\n", 110, "c", 80, "y\n"]],
  ])("leaves the question open after %s", async (_name, steps) => {
    const pasted = ask({ toFile: true });
    await pasted.asked();
    await pasted.send(...steps, 300);
    expect(pasted.settled()).toBeUndefined();
    expect(pasted.screen()).toBe(`${question}  ${IGNORED}\n${question}`);
    await pasted.send("n\n");
    await pasted.answer;
    expect(pasted.settled()).toBe("answered n");
  });

  it("waits for the end of a block that began before it, however long that takes", async () => {
    const pasted = ask({ toFile: true, early: "a\n" });
    // For longer than the second after which a question at the terminal opens anyway.
    for (let line = 0; line < 15; line += 1) await pasted.send(75, line === 14 ? "y\n" : "b\n");
    expect(pasted.screen()).toBe("");
    await pasted.asked();
    expect(pasted.screen()).toContain("A line sent before this question was ready");
    await pasted.send(300);
    expect(pasted.settled()).toBeUndefined();
    await pasted.send("n\n");
    await pasted.answer;
    expect(pasted.settled()).toBe("answered n");
  });

  it.each([
    ["Ctrl+C", "Aborted with Ctrl+C"],
    ["the signal", "The operation was aborted"],
  ])("ends with %s while a block is still arriving", async (end, message) => {
    const stop = new AbortController();
    const pasted = ask({ toFile: true, early: "line\n", signal: stop.signal });
    const feed = setInterval(() => void pasted.send("line\n"), 20);
    await pause(150);
    if (end === "Ctrl+C") await pasted.send("\u0003");
    else stop.abort();
    await pasted.answer;
    clearInterval(feed);
    expect(pasted.settled()).toBe(`AbortError: ${message}`);
    expect(pasted.raw()).toBe(false);
  });

  it("stays open at the end of input and ends when the signal aborts", async () => {
    const stop = new AbortController();
    const waiting = ask({ toFile: true, signal: stop.signal });
    await waiting.asked();
    waiting.end();
    await pause(200);
    expect(waiting.settled()).toBeUndefined();
    stop.abort();
    await waiting.answer;
    expect(waiting.settled()).toBe("AbortError: The operation was aborted");
    expect(waiting.screen()).toBe(`${question}\n`);
  });
});
