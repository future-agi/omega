import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  asksForPipe,
  chatPromptArgument,
  hasEmptyChatPromptArgument,
  NO_MESSAGE,
  withAskWord,
} from "./launch-args.js";
import { readPipedMessage } from "./piped-message.js";
import { launchRefusalSentence } from "./tui-routing.js";

const said: string[] = [];
const roots: string[] = [];
afterEach(() => {
  said.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const read = (write: (pipe: PassThrough) => void, waits = { sayMs: 40, endMs: 160 }) => {
  const pipe = new PassThrough();
  write(pipe);
  return readPipedMessage(pipe, (line) => said.push(line), waits);
};

describe("a message from a pipe", () => {
  const TEXT = "/exit\n\nGrüße, 日本\n!rm -rf x\n";
  it.each<[string, Buffer]>([
    ["UTF-8", Buffer.from(TEXT)],
    ["UTF-8 with a mark", Buffer.from(`\uFEFF${TEXT}`)],
    ["UTF-16 with a mark", Buffer.from(`\uFEFF${TEXT}`, "utf16le")],
    ["UTF-16 without one", Buffer.from(`${"plain words ".repeat(9)}${TEXT}`, "utf16le")],
    ["UTF-16, the other order", Buffer.from(`\uFEFF${TEXT}`, "utf16le").swap16()],
  ])("comes whole, as one text: %s", async (_name, bytes) => {
    const message = await read((pipe) => {
      pipe.write(bytes.subarray(0, 7)); // in the middle of a letter
      pipe.end(bytes.subarray(7));
    });
    expect(message).toEqual({
      text: expect.stringMatching(/^(?:plain words )*\/exit\n\nGrüße, 日本\n!rm -rf x\n$/u),
    });
    expect(said).toEqual([]);
  });

  it("says what it waits for, and a slow program is no empty one", async () => {
    const message = await read((pipe) => {
      setTimeout(() => pipe.write("first"), 100);
      setTimeout(() => pipe.end(" second"), 320); // longer than the wait for the first sign
    });
    expect(message).toEqual({ text: "first second" });
    expect(said).toEqual(["Waiting for your message from the pipe.\n"]);
  });

  it.each<[string, (pipe: PassThrough) => void]>([
    ["nothing", (pipe) => pipe.end()],
    ["blanks and a mark", (pipe) => pipe.end("\uFEFF \r\n\n")],
    ["a pipe that stays open and silent", () => undefined],
  ])("is missing: %s", async (_name, write) => {
    expect(await read(write)).toEqual({ problem: NO_MESSAGE });
  });

  it("is asked for by -p without words, and by nothing else", () => {
    const asks = (line: string): boolean => asksForPipe(withAskWord(line.split(" ")));
    for (const line of [
      "-p",
      "--print --json",
      "--prompt",
      "-p --model gpt-4o",
      "--continue -p",
      "-p --",
    ])
      expect(asks(line), line).toBe(true);
    for (const line of [
      "--json",
      "-p hi",
      "-p -- hi",
      "hi -p",
      "-- --print",
      "--print=hi",
      "-p -",
      "-",
    ])
      expect(asks(line), line).toBe(false);
    expect(asksForPipe(["-p", ""])).toBe(false);
  });

  it("finds the words where other chats have them", () => {
    const words = (args: string[]): string | undefined => {
      const all = withAskWord(args);
      return hasEmptyChatPromptArgument(all) ? "none" : chatPromptArgument(all)?.text;
    };
    expect(words(["--print=count the beds"])).toBe("count the beds");
    expect(words(["--prompt=one\ntwo"])).toBe("one\ntwo");
    expect(words(["count the beds", "--print"])).toBe("count the beds");
    expect(words(["count", "-p", "--json"])).toBe("count");
    expect([
      words(["--print="]),
      words(["-p", ""]),
      words(["-p"]),
      words(["-p", "--json"]),
    ]).toEqual(["none", "none", "none", "none"]);
    expect(withAskWord(["--print=--odd", "--", "--print"])).toEqual([
      "--print=--odd",
      "--",
      "--print",
    ]);
  });
});

it("says why a chat did not start in one sentence, beside the long text on stdout", () => {
  const sentence = (args: string[]): string => launchRefusalSentence(args, {});
  expect(sentence(["--nonsense"])).toBe("omega chat did not start: unknown flag --nonsense.");
  expect(sentence(["--moodel", "x"])).toBe(
    "omega chat did not start: unknown flag --moodel. did you mean --model?",
  );
  expect(sentence(["--permission-mode", "plan"])).toContain("--permission-profile <name>");
  expect(sentence(["--agent", "x"])).toContain("omega agents run");
  expect(sentence(["--session"])).toBe("omega chat did not start: --session needs a value.");
});

describe("omega chat without a terminal", () => {
  const start = async (
    args: string[],
    input: string | undefined,
    files: Readonly<Record<string, string>> = {},
  ): Promise<{ code: number | null; out: string; err: string }> => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-piped-"));
    roots.push(root);
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name), text);
    const env = {
      PATH: process.env["PATH"],
      HOME: root,
      USERPROFILE: root,
      SystemRoot: process.env["SystemRoot"],
      OMEGA_HOME: path.join(root, "home"),
      OMEGA_TELEMETRY: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    };
    const bin = path.resolve(import.meta.dirname, "../../dist/index.js");
    const child = spawn(process.execPath, [bin, "chat", "--backend", "echo", ...args], {
      cwd: root,
      env,
    });
    let [out, err] = ["", ""];
    child.stdout.on("data", (part) => (out += String(part)));
    child.stderr.on("data", (part) => (err += String(part)));
    child.stdin.end(input);
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    return { code, out, err };
  };

  it.each(["/learn always use tabs", "remember: always use tabs", "from now on use tabs"])(
    "takes nothing in the pipe for the words of a person: %s",
    async (first) => {
      const text = `${first}\nmail me@example.test, see @notes.txt`;
      const { code, out, err } = await start(["-p"], text, { "notes.txt": "BODY OF THE FILE" });
      expect(code).toBe(0);
      expect(out.replace(/\n\s*/gu, "\n")).toContain(`Echo: ${text}`);
      expect(out + err).not.toMatch(/BODY OF THE FILE|included|noted|learned|convention/iu);
    },
    60_000,
  );

  it("sends the pipe as one message, and a command in it does not run", async () => {
    const { code, out } = await start(["-p"], "/exit\n\n!echo ran\nlast line\n");
    expect(code).toBe(0);
    expect(out).toMatch(/Echo: \/exit\n\s*\n\s*!echo ran\n\s*last line/u);
    expect(out).toContain("turn=1");
  }, 60_000);

  it.each<[string, string[], string | undefined, number]>([
    ["-p and an empty pipe", ["-p"], "", 2],
    ["-p with empty words", ["-p", ""], "", 2],
    ["nothing at all: a script that runs today still ends well", [], "", 0],
  ])(
    "says that a message is missing: %s",
    async (_name, args, input, code) => {
      const run = await start(args, input);
      expect([run.code, run.err]).toEqual([code, expect.stringContaining(NO_MESSAGE)]);
    },
    60_000,
  );

  it("names an unknown option on stderr too, and does not wait for the pipe", async () => {
    const run = await start(["--nonsense", "-p"], undefined);
    expect([run.code, run.err.trim()]).toEqual([
      1,
      "omega chat did not start: unknown flag --nonsense.",
    ]);
    expect(run.out).toContain("Supported flags:");
  }, 60_000);

  it("leaves a pipe beside words and a pipe of lines as they were", async () => {
    const beside = await start(["-p", "the question"], "the file\n");
    expect(beside.out).toContain("Echo: the question");
    expect(beside.out + beside.err).not.toMatch(/the file|No message/u);
    for (const args of [[], ["-p", "-"]]) {
      const lines = await start(args, "one\ntwo\n");
      expect(lines.out).toContain("turn=2");
      expect(lines.err).not.toContain("No message");
    }
  }, 60_000);
});
