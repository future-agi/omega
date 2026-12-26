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
