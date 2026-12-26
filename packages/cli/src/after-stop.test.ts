/** A question in the terminal goes on after Ctrl-Z and `fg`; chat/line-chat-after-fg.pty.test.ts shows it in a real terminal. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { goOnAfterStop, noAnswerAfterStop } from "./after-stop.js";

it("reads on after the signal that says the process runs again", async () => {
  const input = new PassThrough();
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

it("a command that asks about text it wrote before takes no yes after a stop, and says so", async () => {
  const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    const input = new PassThrough();
    const output = new PassThrough();
    let isOpen = false;
    const readline = noAnswerAfterStop(createInterface({ input, output, terminal: true }), () => isOpen);
    const stop = (): void => {
      readline.pause();
      readline.emit("SIGCONT");
    };
    stop(); // between two questions there is nothing to say
    await new Promise((resolve) => setImmediate(resolve));
    expect(said).not.toHaveBeenCalled();
    isOpen = true;
    const answer = readline.question("Delete it? [y/N] ");
    input.write("y");
    await new Promise((resolve) => setImmediate(resolve));
    output.read();
    stop();
    setImmediate(() => input.write("y\r"));
    await expect(answer).resolves.toBe("");
    expect(String(output.read())).not.toContain("Delete it?"); // readline writes it once by itself, that is enough
    expect(said.mock.calls.flat().join("")).toContain("it is not answered");
    readline.close();
  } finally {
    said.mockRestore();
  }
});

/** A question that gets Ctrl-Z, and the keys that the terminal kept for it, before Node tells that the process runs again. */
function stoppedQuestion(keys = "\u001a") {
  const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const input = new PassThrough();
  const readline = noAnswerAfterStop(createInterface({ input, output: new PassThrough(), terminal: true }));
  const answer = readline.question("Delete it? [y/N] ");
  input.write(keys);
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const end = (): void => {
    readline.close();
    kill.mockRestore();
    said.mockRestore();
  };
  return { readline, input, answer, turn, kill, said, end };
}

it("a yes typed behind `fg` waits until the command knows of the stop", async () => {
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

it.each([
  ["an answer", "\u001ay\r"],
  ["Enter behind an answer", "yes\u001a\r"],
])("%s in one piece with Ctrl-Z is no yes", async (_, keys) => {
  const { answer, end } = stoppedQuestion(keys);
  try {
    await expect(answer).resolves.toBe("");
  } finally {
    end();
  }
});

it("two Ctrl-Z in one piece are said once and leave nothing that reads on", async () => {
  const { readline, input, answer, turn, kill, said, end } = stoppedQuestion("\u001a\u001a");
  try {
    while (kill.mock.calls.length < 2) await new Promise<void>((resolve) => process.nextTick(resolve));
    process.emit("SIGCONT");
    await expect(answer).resolves.toBe("");
    readline.close();
    for (let turns = 0; turns < 4; turns += 1) await turn();
    expect(input.isPaused()).toBe(true); // else the terminal keeps the command alive
    expect(said.mock.calls.flat().join("").match(/it is not answered/gu)).toHaveLength(1);
  } finally {
    end();
  }
});

it("a Ctrl-Z that stops nothing keeps no key back", async () => {
  const { input, answer, kill, turn, end } = stoppedQuestion();
  try {
    while (kill.mock.calls.length === 0) await turn();
    input.write("y\r");
    await expect(answer).resolves.toBe("y");
  } finally {
    end();
  }
});

/** Files that open an interface without it, and why. */
const OTHERS: Readonly<Record<string, string>> = {
  "chat/directory-trust-line-card.ts": "attachPasteInput does it",
  "chat/input-source.ts": "attachPasteInput does it",
  "threads-admin.ts": "reads whole lines, so the terminal handles Ctrl-Z itself",
};

it("every place that asks in the terminal has it, or stands on the list", () => {
  const src = path.dirname(fileURLToPath(import.meta.url));
  const without = readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((file) => file.split(path.sep).join("/"))
    .filter((file) => /\.tsx?$/u.test(file) && !/\.(?:test|test-helper)\.tsx?$/u.test(file))
    .filter((file) =>
      /(?<!(?:goOn|noAnswer)AfterStop\()createInterface\(/u.test(
        readFileSync(path.join(src, file), "utf8"),
      ),
    );
  expect(without.sort()).toEqual(Object.keys(OTHERS).sort());
});
