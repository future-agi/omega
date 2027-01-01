/** A question in the terminal goes on after Ctrl-Z and `fg`; chat/line-chat-after-fg.pty.test.ts shows it in a real terminal. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface as createLines } from "node:readline";
import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { askAnewAfterStop, goOnAfterStop, noAnswerAfterStop, onceMoreAfterStop } from "./after-stop.js";

const terminal = () => Object.assign(new PassThrough(), { isTTY: true });

it("reads on after the signal that says the process runs again", async () => {
  const input = terminal();
  const readline = goOnAfterStop(
    createInterface({ input, output: new PassThrough(), terminal: true }),
  );
  const answer = readline.question("? ");
  readline.pause(); // as readline does itself before it hands the signal on
  readline.emit("SIGCONT");
  input.write("y\r");
  await expect(answer).resolves.toBe("y");
  readline.close();
});

it("a command that asks about text it wrote before takes no yes after a stop, and says so where it asked", async () => {
  const input = terminal();
  const output = new PassThrough();
  let isOpen = false;
  const readline = noAnswerAfterStop(createInterface({ input, output, terminal: true }), () => isOpen);
  const stop = (): void => {
    readline.pause();
    readline.emit("SIGCONT");
    process.emit("SIGCONT");
  };
  stop(); // between two questions there is nothing to say
  await new Promise((resolve) => setImmediate(resolve));
  expect(output.read()).toBeNull();
  isOpen = true;
  const answer = readline.question("Delete it? [y/N] ");
  input.write("y");
  await new Promise((resolve) => setImmediate(resolve));
  output.read();
  stop();
  setImmediate(() => input.write("y\r"));
  await expect(answer).resolves.toBe("");
  const written = String(output.read());
  expect(written).not.toContain("Delete it?"); // readline writes it once by itself, that is enough
  expect(written).toContain("it is not answered");
  readline.close();
});

/** Ctrl-Z stops a program everywhere but on Windows, where readline does nothing for it. The tests with it hold only there. */
const STOPS = process.platform !== "win32";

/** A question that gets Ctrl-Z, and the keys that the terminal kept for it, before Node tells that the process runs again. */
function stoppedQuestion(keys = "\u001a") {
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const input = terminal();
  const output = new PassThrough();
  const readline = noAnswerAfterStop(createInterface({ input, output, terminal: true }));
  const answer = readline.question("Delete it? [y/N] ");
  input.write(keys);
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const end = (): void => {
    readline.close();
    kill.mockRestore();
  };
  return { readline, input, output, answer, turn, kill, end };
}

it("a yes typed behind `fg` waits until the command knows of the stop", async () => {
  if (!STOPS) return;
  const { input, answer, kill, end } = stoppedQuestion();
  try {
    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(process.pid, "SIGTSTP"), { interval: 0 });
    input.write("y\r");
    process.nextTick(() => process.emit("SIGCONT"));
    await expect(answer).resolves.toBe("");
  } finally {
    end();
  }
});

it("a yes that waited in the terminal for a stop without Ctrl-Z is none, as after `kill -STOP`", async () => {
  const { input, answer, end } = stoppedQuestion("");
  try {
    input.write("y\r");
    process.nextTick(() => process.emit("SIGCONT"));
    await expect(answer).resolves.toBe("");
  } finally {
    end();
  }
});

it("ends the question without a yes also when only its input is a terminal, as with `| tee log`", async () => {
  const input = terminal();
  const output = new PassThrough();
  const readline = noAnswerAfterStop(createInterface({ input, output, terminal: false }));
  const answer = readline.question("Delete it? [y/N] ");
  process.emit("SIGCONT");
  setImmediate(() => input.write("y\n"));
  await expect(answer).resolves.toBe("");
  expect(String(output.read())).toContain("it is not answered");
  readline.close();
});

it.each([
  ["another question", {}, ["n"]],
  ["the next message", undefined, ["n", "y"]],
])("a line right behind an answer is none to the next question: it stands before %s", async (_, next, expected) => {
  const input = terminal();
  let open: object | undefined = {};
  const readline = goOnAfterStop(createInterface({ input, output: new PassThrough(), terminal: true }), () => open);
  const lines: string[] = [];
  readline.on("line", (line) => {
    lines.push(line);
    open = next;
  });
  input.write("n\r");
  input.write("y\r");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lines).toEqual(expected);
  readline.close();
});

it("what is typed at a question that is gone a moment later answers nothing, and the next line is whole", async () => {
  const input = terminal();
  let open: object | undefined = {};
  const readline = goOnAfterStop(createInterface({ input, output: new PassThrough(), terminal: true }), () => open);
  const lines: string[] = [];
  readline.on("line", (line) => lines.push(line));
  input.write("yes\r");
  await new Promise((resolve) => setImmediate(resolve)); // read, and not handed on yet
  open = undefined;
  input.write("a message\r");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lines).toEqual(["a message"]);
  readline.close();
});

it("an answer counts when the terminal goes away right behind it, and that is no error", async () => {
  const input = terminal();
  const failed = vi.fn();
  input.on("error", failed);
  const readline = noAnswerAfterStop(createInterface({ input, output: new PassThrough(), terminal: true }));
  const lines: string[] = [];
  readline.on("line", (line) => {
    lines.push(line);
    readline.pause();
  });
  input.write("one\r");
  input.write("two\r");
  input.end();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lines).toEqual(["one"]);
  expect(failed).not.toHaveBeenCalled();
});

it.each([
  ["an answer", "\u001ay\r"],
  ["Enter behind an answer", "yes\u001a\r"],
])("%s in one piece with Ctrl-Z is no yes", async (_, keys) => {
  if (!STOPS) return;
  const { answer, end } = stoppedQuestion(keys);
  try {
    await expect(answer).resolves.toBe("");
  } finally {
    end();
  }
});

it("two Ctrl-Z in one piece are said once and leave nothing that reads on", async () => {
  if (!STOPS) return;
  const { readline, input, output, answer, turn, kill, end } = stoppedQuestion("\u001a\u001a");
  try {
    while (kill.mock.calls.length < 2) await turn();
    process.emit("SIGCONT");
    await expect(answer).resolves.toBe("");
    readline.close();
    for (let turns = 0; turns < 4; turns += 1) await turn();
    expect(input.isPaused()).toBe(true); // else the terminal keeps the command alive
    expect(String(output.read()).match(/it is not answered/gu)).toHaveLength(1);
  } finally {
    end();
  }
});

it("a Ctrl-Z that stops nothing keeps no key back", async () => {
  if (!STOPS) return;
  const { input, answer, kill, turn, end } = stoppedQuestion();
  try {
    while (kill.mock.calls.length === 0) await turn();
    input.write("y\r");
    await expect(answer).resolves.toBe("y");
  } finally {
    end();
  }
});

it.each([
  ["a terminal", terminal],
  ["another stream", () => new PassThrough()],
])("on Windows a key behind Ctrl-Z is an answer like any other, from %s", async (_, stream) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    const input = stream();
    const readline = noAnswerAfterStop(createInterface({ input, output: new PassThrough(), terminal: true }));
    const answer = readline.question("Delete it? [y/N] ");
    input.write("\u001ay\r");
    await expect(answer).resolves.toBe("y");
    readline.close();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

it.each([
  ["what was typed before the stop", "ye", "s\r", "s"],
  ["a yes that was typed behind `fg`", "", "", "no"],
])("a reader of many questions asks the open one anew, without %s", async (_, before, after, expected) => {
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const input = terminal();
  let write: (() => void) | undefined = vi.fn();
  const written = write;
  const readline = askAnewAfterStop(createLines({ input, output: new PassThrough(), terminal: true }), () => write);
  try {
    const answer = new Promise<string>((resolve) => {
      readline.question("Accept? ", (line) => {
        write = undefined;
        resolve(line);
      });
    });
    input.write(before);
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (after === "") input.write("yes\r"); // read before Node tells of the stop
    process.nextTick(() => process.emit("SIGCONT"));
    await vi.waitFor(() => expect(written).toHaveBeenCalledOnce());
    input.write(after === "" ? "no\r" : after);
    await expect(answer).resolves.toBe(expected);
    process.emit("SIGCONT"); // no question is open any more
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toHaveBeenCalledOnce();
  } finally {
    readline.close();
    said.mockRestore();
    kill.mockRestore();
  }
  expect(process.listenerCount("SIGCONT")).toBe(0);
});

it("sends single keys again after every stop, also after one that the system dropped", async () => {
  if (!STOPS) return;
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const modes: string[] = [];
  const input = Object.assign(terminal(), {
    isRaw: false,
    setRawMode(mode: boolean) {
      modes.push(`${mode}`);
      input.isRaw = mode;
    },
  });
  const readline = goOnAfterStop(createInterface({ input, output: new PassThrough(), terminal: true }));
  try {
    const answer = readline.question("Token: ");
    modes.length = 0;
    input.write("\u001a"); // nothing stops, and no signal comes
    await vi.waitFor(() => expect(modes).toEqual(["false", "true"]));
    modes.length = 0;
    process.emit("SIGCONT"); // a stop from outside
    expect(modes).toEqual(["false", "true"]);
    input.write("t\r");
    await expect(answer).resolves.toBe("t");
  } finally {
    readline.close();
    kill.mockRestore();
  }
  expect(input.isRaw).toBe(false);
  expect(process.listenerCount("SIGCONT")).toBe(0);
});

it("in the background it waits for `fg`, and then asks once", async () => {
  const seen: string[] = [];
  const input = {
    isRaw: true,
    setRawMode: (mode: boolean) => {
      seen.push(`raw ${mode}`);
      // Here the system stops a program in the background; it goes on behind `fg`, and that is told as well.
      if (!mode && seen.length < 4) setImmediate(() => process.emit("SIGCONT"));
    },
  };
  const end = onceMoreAfterStop(input, () => seen.push("forget"), () => seen.push("ask"));
  process.emit("SIGCONT");
  await new Promise((resolve) => setTimeout(resolve, 30));
  end();
  expect(seen).toEqual(["forget", "raw false", "raw true", "forget", "raw false", "raw true", "ask"]);
  expect(process.listenerCount("SIGCONT")).toBe(0);
});

/** Files that open an interface without it, and why. */
const OTHERS: Readonly<Record<string, string>> = {
  "chat/line-answer.ts": "attachPasteInput does it",
  "chat/input-source.ts": "attachPasteInput does it",
  "threads-admin.ts": "reads whole lines, so the terminal handles Ctrl-Z itself",
};

/** Files that only read on after a stop, and why keys that were typed meanwhile do no harm there. Every other question is not answered. */
const ONLY_READS_ON: Readonly<Record<string, string>> = {
  "chat/pasted-input.ts": "the line chat asks again itself",
  "code-worker-answer-reader.ts": "the card asks anew itself",
  "hub/hub-registry-command.ts": "reads a token, there is no yes",
  "mcp-command.ts": "reads a code, there is no yes",
};

/** The files of the package, without tests, in which `pattern` is found. */
function filesWith(pattern: RegExp): string[] {
  const src = path.dirname(fileURLToPath(import.meta.url));
  return readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((file) => file.split(path.sep).join("/"))
    .filter((file) => /\.tsx?$/u.test(file) && !/\.(?:test|test-helper)\.tsx?$/u.test(file))
    .filter((file) => pattern.test(readFileSync(path.join(src, file), "utf8")))
    .sort();
}

it("every place that asks in the terminal has it, or stands on the list", () => {
  expect(filesWith(/(?<!(?:goOn|noAnswer|askAnew)AfterStop\(\s*)createInterface\(/u)).toEqual(
    Object.keys(OTHERS).sort(),
  );
  expect(filesWith(/\bgoOnAfterStop\(/u)).toEqual(Object.keys(ONLY_READS_ON).sort());
  expect(filesWith(/\baskAnewAfterStop\(/u)).toEqual(["auth-command.ts"]); // keys, and the yes to the terms of a subscription
});
