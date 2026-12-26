import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  asksForPipe,
  chatPromptArgument,
  EMPTY_PROMPT,
  hasEmptyChatPromptArgument,
  NO_MESSAGE,
  withAskWord,
} from "./launch-args.js";
import { readPipedMessage } from "./piped-message.js";
import { launchRefusalSentence } from "./tui-routing.js";

/** Runs a program whose stderr is a terminal and whose stdout is none. Gives its code, its stdout and its stderr. */
const AT_A_TERMINAL = `
import json, os, pty, select, subprocess, sys
own, theirs = pty.openpty()
run = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=theirs)
err = b""
while True:
    ended = run.poll() is not None
    if select.select([own], [], [], 0.2)[0]:
        err += os.read(own, 65536)
    elif ended:
        break
print(json.dumps([run.returncode, run.stdout.read().decode(), err.decode()]))
`;

const said: string[] = [];
const roots: string[] = [];
afterEach(() => {
  said.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const read = (
  write: (pipe: PassThrough) => void,
  waits = { sayMs: 40, endMs: 160, openMs: 5_000 },
) => {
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

  it("says once that a pipe is still open, and sends all of it at its end", async () => {
    const message = await read(
      (pipe) => {
        pipe.write("one ");
        setTimeout(() => pipe.write("two "), 150);
        setTimeout(() => pipe.end("three"), 300);
      },
      { sayMs: 40, endMs: 60, openMs: 50 },
    );
    expect(message).toEqual({ text: "one two three" });
    expect(said).toEqual(["The pipe is still open. The message goes out when it ends.\n"]);
  });

  it.each([
    "サーバーの設定を確認してください。",
    "请检查 config.json 的设置",
    "百慕大",
    "一　二",
    "설정을 확인하세요 😀",
    "Проверь настройки",
    "Έλεγξε",
    "בדוק את ההגדרות",
    "تحقق من الإعدادات",
  ])("reads UTF-16 without a mark in every script: %s", async (words) => {
    const text = `${words}\r\n`; // PowerShell ends each line so
    expect(await read((pipe) => pipe.end(Buffer.from(text, "utf16le")))).toEqual({ text });
    expect(await read((pipe) => pipe.end(text))).toEqual({ text });
    expect(said).toEqual([]);
  });

  it.each<[string, string]>([
    ["code page 437", "15 20 64 65 75 78 20 82 6c 8a 76 65"], // § deux élève
    ["code page 850", "67 72 81 6e"], // grün
    ["a list with zeros", Buffer.from("./a.txt\0./notes/b.txt\0").toString("hex")],
  ])("takes no other text for Chinese: %s", async (_name, hex) => {
    const message = await read((pipe) => pipe.end(Buffer.from(hex.replaceAll(" ", ""), "hex")));
    expect(message.text).not.toMatch(/\p{sc=Han}/u);
    expect(message.text).toMatch(/deux|gr|notes/u);
  });

  it.each([
    "报告.docx\0照片/北京.jpg\0说明.md\0",
    "Ποια είναι παλιά;\n./αναφορά.txt\0./φωτογραφία.jpg\0",
    "größe\0übung\0",
    "Fix the start\n\nIt was late.\n\0Add a test\n\0", // git log -z --format=%B
    "修复启动问题\n\0Größe der Übung\n\0",
    "wip\n\0fix\n\0v1.2.3\n\0",
    "lint\n\0",
  ])("reads a list with zeros as UTF-8, whatever its length: %j", async (list) => {
    for (const text of [list, `x${list}`]) // each byte once at an even and once at an odd place
      expect(await read((pipe) => pipe.end(text))).toEqual({ text });
    expect(said).toEqual([]);
  });

  it.each<[string, Buffer]>([
    ["code page 850, as cmd.exe sends it", Buffer.from([0x67, 0x72, 0x81, 0xe1, 0x65])],
    ["Latin-1", Buffer.from("grüße", "latin1")],
    ["a letter cut in two", Buffer.from("grüße").subarray(0, 3)],
  ])("says that letters were replaced: %s", async (_name, bytes) => {
    const message = await read((pipe) => pipe.end(bytes));
    expect(message.text).toMatch(/^gr\uFFFD/u);
    expect(said).toEqual([expect.stringContaining("are replaced by \uFFFD")]);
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
    isRead = false,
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
    const backend = args.includes("--backend") ? [] : ["--backend", "echo"];
    const chat = [process.execPath, bin, "chat", ...backend, ...args];
    const [program, ...rest] = isRead ? ["python3", "-I", "-c", AT_A_TERMINAL, ...chat] : chat;
    const child = spawn(program!, rest, { cwd: root, env });
    let [out, err] = ["", ""];
    child.stdout.on("data", (part) => (out += String(part)));
    child.stderr.on("data", (part) => (err += String(part)));
    child.stdin.end(input);
    let code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    if (isRead) [code, out, err] = JSON.parse(out) as [number, string, string];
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

  // A job can take any new line on stderr for a failure: it finds there what 1.14.2 wrote, and a person reads the reason.
  it.each<[string, string[], number, string, string]>([
    ["-p and an empty pipe", ["-p"], 2, NO_MESSAGE, `${EMPTY_PROMPT}\n`],
    ["-p with empty words", ["-p", ""], 2, NO_MESSAGE, `${EMPTY_PROMPT}\n`],
    ["an option it does not know", ["--nope", "hi"], 1, "did not start: unknown flag --nope.", ""],
    ["an option without its value", ["--model"], 1, "did not start: --model needs a value.", ""],
    [
      "a backend it does not know",
      ["--backend", "opneai", "hi"],
      2,
      'omega chat: no backend named "opneai". The message was not sent.',
      "",
    ],
  ])(
    "says why nothing was sent where a person reads stderr: %s",
    async (_name, args, code, reason, before) => {
      const job = await start(args, "");
      expect([job.code, job.err]).toEqual([code, before]);
      if (process.platform === "win32") return; // no Python there
      const person = await start(args, "", {}, true);
      expect([person.code, person.err]).toEqual([code, expect.stringContaining(reason)]);
    },
    60_000,
  );

  it("ends well without a message, and says so only to a person", async () => {
    const job = await start([], "");
    expect([job.code, job.err]).toEqual([0, expect.not.stringContaining(NO_MESSAGE)]);
    const json = await start(["-p", "--json"], "");
    expect([json.code, JSON.parse(json.out)]).toEqual([2, { ok: false, error: EMPTY_PROMPT }]);
    if (process.platform === "win32") return;
    const person = await start([], "", {}, true);
    expect([person.code, person.err]).toEqual([0, expect.stringContaining(NO_MESSAGE)]);
  }, 60_000);

  it("does not wait for the pipe when an option is unknown", async () => {
    const run = await start(["--nonsense", "-p"], undefined);
    expect([run.code, run.err]).toEqual([1, ""]);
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
