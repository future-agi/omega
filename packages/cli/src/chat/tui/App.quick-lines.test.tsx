import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatTuiController } from "./types.js";

// What a multiplexer around the test run says about itself must not decide these tests.
vi.hoisted(() => {
  for (const name of ["TMUX", "STY", "ZELLIJ"]) delete process.env[name];
  process.env["TERM"] = "xterm-256color";
});

import { ChatApp } from "./App.js";
import { allSlashCommandEntries } from "./slash.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { pasteMarkers } from "./paste-markers.js";
import type { TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
beforeEach(() => {
  pasteMarkers.forget();
  pasteMarkers.request(); // the test output is no terminal, so the App does not ask
  pasteMarkers.read("\x1b[>0;276;0c"); // the terminal's name
});
afterEach(() => cleanup());

const STATUS = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;
const MARKS_PASTES = "\x1b[?2004;1$y";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const KEPT = "Only the first line ran.";
const KEY = ["sk", "proj", "FAKE0123456789abcdefABCDEF0123456789"].join("-");

async function open() {
  await allSlashCommandEntries();
  const sent: string[] = [];
  const base = createMockTuiController({
    schedule: (fn) => {
      fn();
    },
  });
  const controller: ChatTuiController = Object.assign(Object.create(base) as ChatTuiController, {
    submit: (text: string) => {
      sent.push(`message ${text}`);
    },
    runShell: (command: string) => {
      sent.push(`shell ${command}`);
    },
    dispatchSlash: (command: string) => {
      sent.push(`command ${command}`);
    },
  });
  const view = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
  await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
  return { ...view, sent };
}

describe("lines typed so quickly that they arrive in one read", () => {
  it.each([
    ["a message", "first", ["message first", "message second one"]],
    ["/status", "/status", ["command /status", "message second one"]],
    ["a shell line", "!echo hi", ["shell echo hi", "message second one"]],
  ])(
    "a terminal that marks pastes: %s and the message after it are two entries",
    async (_name, line, expected) => {
      const { stdin, sent } = await open();
      stdin.write(MARKS_PASTES);
      stdin.write(`${line}\rsecond one\r`);
      await vi.waitFor(() => expect(sent).toEqual(expected));
    },
  );

  it.each(["/help", "/keys", "/clear"])(
    "a terminal that marks pastes: %s does not get the message after it",
    async (line) => {
      const { stdin, sent, frames } = await open();
      stdin.write(MARKS_PASTES);
      stdin.write(`${line}\rzweite Zeile 你好\r`);
      await vi.waitFor(() => expect(sent.at(-1)).toBe("message zweite Zeile 你好"));
      expect(sent.filter((entry) => entry.includes("zweite"))).toHaveLength(1);
      expect(frames.join("\n")).not.toContain("Commands matching");
    },
  );

  it("Backspace among them corrects the line it was typed in", async () => {
    const { stdin, sent } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/statux\x7fs\rthx\x7fe end\r");
    await vi.waitFor(() => expect(sent).toEqual(["command /status", "message the end"]));
  });

  it.each([
    ["a message with a key", `my key ${KEY}`, "Not sent: this message has"],
    ["a line that lacks its key", "!echo [key left out]", "Not sent: this line had a key"],
  ])("%s goes back above what was typed after it", async (_name, line, why) => {
    const { stdin, sent, lastFrame } = await open();
    const box = (): string => (lastFrame() ?? "").replace(/[\s│]+/gu, " ");
    stdin.write(MARKS_PASTES);
    stdin.write(`one\r${line}\rnot yet`);
    await vi.waitFor(() => expect(box()).toContain(why));
    expect(box()).toContain(`› ${line} not yet`);
    expect(sent).toEqual(["message one"]);
  });

  it("sends the message with a key and the text below it after one more Enter", async () => {
    const { stdin, sent, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write(`one\rmy key ${KEY}\rnot yet`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Not sent: this message has"));
    await pause(1_000);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["message one", `message my key ${KEY}\nnot yet`]));
  });

  it("keeps a line that is not finished in the box, and drops a second Enter", async () => {
    const { stdin, sent, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("one\r\rtwo\rnot yet");
    await vi.waitFor(() => expect(sent).toEqual(["message one", "message two"]));
    expect(lastFrame() ?? "").toContain("› not yet");
  });

  it.each([
    ["/status", "command /status"],
    ["!echo hi", "shell echo hi"],
  ])("any other terminal: nothing runs by itself, and Enter runs %s alone", async (line, entry) => {
    const { stdin, sent, lastFrame } = await open();
    stdin.write(`${line}\rsecond one\rthird`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("third"));
    expect(sent).toEqual([]);
    await pause(150);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual([entry]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("› second one"));
    expect(lastFrame() ?? "").toContain(KEPT);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual([entry, "message second one\nthird"]));
  });

  it("a marked paste and Shift+Enter keep their command whole", async () => {
    const { stdin, sent, lastFrame } = await open();
    stdin.write("\x1b[200~!echo a\recho b\x1b[201~");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("echo b"));
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["shell echo a\necho b"]));
    stdin.write("!echo c");
    stdin.write("\x1b[13;2u");
    stdin.write("echo d");
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["shell echo a\necho b", "shell echo c\necho d"]));
  });

  it.each([
    ["one line", ["!last\r"]],
    ["only a line break", ["!last", "\r"]],
    ["a full read", [`!${"x".repeat(4_094)}\r`]],
  ])(
    "any other terminal: a long paste whose last read is %s sends nothing",
    async (_name, tail) => {
      const { stdin, sent, lastFrame } = await open();
      if (tail[0]!.length < 4_000) stdin.write("first\rsecond\r");
      for (const part of tail) stdin.write(part);
      await pause(200);
      expect(sent).toEqual([]);
      expect(lastFrame() ?? "").toContain(tail[0]!.length < 4_000 ? "!last" : "!xxx");
    },
  );

  it.each([
    ["right behind the first line break", ["!one\r", "!two\r", "!three\r"]],
    ["before each line break", ["!one", "\r!two", "\r!three"]],
    ["around each line break", ["!one", "\r", "!two", "\r", "!three", "\r"]],
    ["in the middle of the lines", ["!on", "e\r", "!t", "wo\r!thr", "ee\r"]],
  ])("any other terminal: a paste whose reads end %s runs nothing", async (_name, reads) => {
    const { stdin, sent, lastFrame } = await open();
    for (const read of reads) {
      stdin.write(read);
      await pause(25);
    }
    await pause(250);
    expect(sent).toEqual([]);
    expect(lastFrame() ?? "").toMatch(/!one[^]*!two[^]*!three/u);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["shell one"]));
  });

  it("any other terminal: text and Enter in one read is sent a moment later, or before the next key", async () => {
    const { stdin, sent } = await open();
    stdin.write("hello\r");
    expect(sent).toEqual([]);
    await vi.waitFor(() => expect(sent).toEqual(["message hello"]));
    stdin.write("again\r");
    stdin.write("\x1b[A"); // an arrow key is no pasted text
    await vi.waitFor(() => expect(sent).toEqual(["message hello", "message again"]), {
      timeout: 80,
      interval: 5,
    });
  });

  it("the terminal's answer never shows up as text, also in two reads", async () => {
    const { stdin, sent } = await open();
    stdin.write("\x1b[?20");
    await pause(30);
    stdin.write("04;1$y");
    stdin.write("hello\r");
    await vi.waitFor(() => expect(sent).toEqual(["message hello"]));
  });

  it.each([
    ["an answer, where the terminal said nothing", "", "\x1b[?2004;1$y"],
    ["an answer, where the terminal said no", "\x1b[?2004;0$y", "\x1b[?2004;1$y"],
    ["paste markers", "", "\x1b[200~x\x1b[201~"],
  ])("pasted text that holds %s runs nothing", async (_name, answer, inside) => {
    const { stdin, sent, lastFrame } = await open();
    if (answer.length > 0) stdin.write(answer);
    else pasteMarkers.forget(); // the time for an answer is over
    stdin.write(`some text ${inside}\r!touch A\r!touch B\r`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("!touch B"));
    await pause(200);
    expect(sent).toEqual([]);
  });

  it("a paste whose start marker is cut in two sends nothing", async () => {
    const { stdin, sent, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("\x1b[20");
    await pause(30);
    stdin.write("0~one\r!two\rthree\r");
    await pause(30);
    stdin.write("four\rfive\r\x1b[201~");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("five"));
    expect(sent).toEqual([]);
    expect(lastFrame() ?? "").not.toContain("0~");
  });

  it.each([
    ["known", MARKS_PASTES],
    ["unknown", ""],
  ])(
    "markers that come byte by byte still hold the paste together (%s terminal)",
    async (_name, answer) => {
      const { stdin, sent, lastFrame } = await open();
      if (answer.length > 0) stdin.write(answer);
      for (const byte of "\x1b[200~") {
        stdin.write(byte);
        await pause(5);
      }
      stdin.write("!one\r!two\r");
      await pause(30);
      for (const byte of "\x1b[201~") {
        stdin.write(byte);
        await pause(5);
      }
      await pause(250);
      expect(sent).toEqual([]);
      expect(lastFrame() ?? "").toMatch(/!one[^]*!two/u);
    },
  );

  it("the rest of a paste that lost its end marker sends nothing", async () => {
    const { stdin, sent, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("\x1b[200~one\rtwo\r");
    await pause(1_400); // past the flush and the recovery window
    stdin.write("!three\rfour\rfive");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("five"));
    expect(sent).toEqual([]);
  });
});

describe("pastes in lines that came quickly", () => {
  const log = (name: string): string =>
    Array.from({ length: 30 }, (_, i) => `${name} line ${i}`).join("\n");
  const paste = (name: string): string => `\x1b[200~${log(name)}\x1b[201~`;

  it("two lines in one read send their own pastes, though both read the same", async () => {
    const { stdin, sent } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write(`see ${paste("alpha")}\rsee ${paste("beta")}\rsee ${paste("gamma")}`);
    await vi.waitFor(() =>
      expect(sent).toEqual([`message see ${log("alpha")}`, `message see ${log("beta")}`]),
    );
    await pause(50);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent.at(-1)).toBe(`message see ${log("gamma")}`));
  });

  it("the lines kept after a command keep their paste", async () => {
    const { stdin, sent, lastFrame } = await open();
    stdin.write(`!echo hi\rlook: ${paste("alpha")}`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("sent in full"));
    await pause(150);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["shell echo hi"]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("› look: [pasted 30 lines"));
    stdin.write("\r");
    await vi.waitFor(() => expect(sent.at(-1)).toBe(`message look: ${log("alpha")}`));
  });

  it.each([
    ["first line\rsecond line\r", "Enter sends them."],
    ["!echo one\recho two\r", "Enter runs the first line."],
  ])("says that lines which wait in the box were not sent: %j", async (lines, enter) => {
    const { stdin, lastFrame } = await open();
    stdin.write(lines);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain(`Not sent: several lines came together. ${enter}`),
    );
  });
});
