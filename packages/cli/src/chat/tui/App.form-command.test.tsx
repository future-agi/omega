import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EARLY_TEXT_KEPT, FORM_TEXT_DROPPED, FORM_TEXT_KEPT, SECRET_COMMAND_WAITS } from "./form-command.js";
import {
  cleanup,
  KEY,
  CARD,
  MARKS_PASTES,
  newTerminal,
  open,
  OPENS_LATER,
  OPENS_NOTHING,
  pause,
  removeFolders,
  TYPED,
  WAYS,
  WITH_FORM,
} from "./form-command-view.test-helper.js";

vi.hoisted(() => {
  for (const name of ["TMUX", "STY", "ZELLIJ"]) delete process.env[name];
  process.env["TERM"] = "xterm-256color";
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

beforeEach(newTerminal);
afterEach(() => cleanup());
afterAll(removeFolders);

describe.each(CARD)("%s opens a card: text that comes together with it", (command) => {
  it.each(WAYS)("%s: is in the box, and not sent", async (_name, reads) => {
    const { stdin, messages, saved, frames } = await open();
    stdin.write(MARKS_PASTES);
    for (const read of reads(command)) stdin.write(read);
    await vi.waitFor(() =>
      expect(frames.join("\n").replace(/\s+/gu, " ")).toContain(FORM_TEXT_KEPT),
    );
    await pause(100);
    expect(saved.at(-1)).toMatch(new RegExp(`^(1\n)?${TYPED}\n?$`, "u"));
    expect(messages).toEqual([]);
  });
});

describe.each(OPENS_NOTHING)("%s opens no form: text that comes together with it", (command) => {
  it.each(WAYS)(
    "%s: is in the box, and no Enter that came with it sends it",
    async (_name, reads) => {
      const { stdin, messages, frames, lastFrame } = await open();
      stdin.write(MARKS_PASTES);
      for (const read of reads(command)) stdin.write(read);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(TYPED));
      await pause(250);
      expect(messages).toEqual([]);
      expect(frames.join("\n")).not.toContain(FORM_TEXT_DROPPED.slice(0, 40));
    },
  );
});

describe.each(["/setup", "/tools", "/cd ..", "/connect github"])(
  "%s: someone types on at once",
  (command) => {
    it.each([60, 150])("one key every %d ms from the start: nothing is lost", async (gap) => {
      const { stdin, messages, lastFrame } = await open();
      stdin.write(MARKS_PASTES);
      stdin.write(`${command}\r`);
      for (const key of "what time is it") {
        await pause(gap);
        stdin.write(key);
      }
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("what time is it"));
      await pause(700);
      stdin.write("\r");
      await pause(100);
      if (messages.length === 0) stdin.write("\r");
      await vi.waitFor(() => expect(messages).toEqual(["what time is it"]));
    });
  },
);

describe("text that comes together with a command", () => {
  // The first load takes long in a test, and the terminal's answer about pastes counts for a short time.
  beforeAll(async () => {
    await import("../../migrate/index.js");
    await import("./components/MigrateWizardOverlay.js");
  });

  it.each(WAYS)(`${OPENS_LATER}, %s: not sent`, async (_name, reads) => {
    const { stdin, messages, frames } = await open();
    stdin.write(MARKS_PASTES);
    for (const read of reads(OPENS_LATER)) stdin.write(read);
    await vi.waitFor(() => expect(frames.at(-1)).toContain("Migration Wizard"));
    await pause(900);
    expect(messages).toEqual([]);
  });

  it.each(WITH_FORM)(
    "%s: a form that is already open does not hand the rest of the text to the message box",
    async (command) => {
      // The other lists show it in their own search field.
      const shows = ["/sessions", "/continue", "/model"].includes(command);
      const { stdin, messages, saved, frames } = await open();
      stdin.write(MARKS_PASTES);
      for (const read of [`${command}\r`, TYPED.slice(0, 5), TYPED.slice(5, 9), TYPED.slice(9)]) {
        stdin.write(read);
        await pause(20);
      }
      await pause(300);
      expect(messages).toEqual([]);
      expect(saved.join("\n")).not.toContain(TYPED.slice(9));
      if (!shows) expect(frames.join("\n")).not.toContain(TYPED.slice(9));
    },
  );

  it.each([
    ["known", MARKS_PASTES],
    ["other", ""],
  ])(
    "%s terminal: a list that opens after a while sends none of the reads that follow at once",
    async (_name, answer) => {
      const { stdin, messages, frames } = await open();
      if (answer.length > 0) stdin.write(answer);
      for (const read of ["/sessions\r", "1\r", TYPED.slice(0, 9), `${TYPED.slice(9)}\r`]) {
        stdin.write(read);
        await pause(4);
      }
      await pause(180);
      expect(messages).toEqual([]);
      if (answer.length > 0) expect(frames.at(-1)).toContain("resume a session");
    },
  );

  it("what comes after the form has closed is in the box, and not sent", async () => {
    const { stdin, messages, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    for (const read of ["/theme\r", "\r", TYPED.slice(0, 9), TYPED.slice(9), "\r"]) {
      stdin.write(read);
      await pause(25);
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(TYPED.slice(9)));
    await pause(250);
    expect(messages).toEqual([]);
    stdin.write("\x15");
    await pause(150);
    stdin.write("a message\r");
    await vi.waitFor(() => expect(messages).toEqual(["a message"]));
  });

  it.each([
    ["/trust", 1],
    ["/login", 2],
  ])(
    "%s: what is typed before its card and at it is one message, %d Enter sends it",
    async (command, enters) => {
      for (const gap of [60, 150]) {
        newTerminal();
        const { stdin, messages, frames, unmount } = await open({ trust: command === "/trust" });
        stdin.write(MARKS_PASTES);
        stdin.write(`${command}\r`);
        for (const key of "do not, wait") {
          stdin.write(key);
          await pause(gap);
        }
        await pause(300);
        expect(frames.at(-1)).toContain("do not, wait");
        expect(messages).toEqual([]);
        stdin.write("\x1b");
        await pause(300);
        for (let i = 1; i < enters; i += 1) {
          stdin.write("\r");
          await pause(150);
          expect(messages).toEqual([]);
        }
        stdin.write("\r");
        await vi.waitFor(() => expect(messages).toEqual(["do not, wait"]));
        unmount();
      }
    },
    20_000,
  );

  it("a command written right after the form was closed runs", async () => {
    const { stdin, messages, frames, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/ps\r");
    await pause(60);
    stdin.write("\x1b");
    await pause(40);
    stdin.write("/theme\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("live preview"));
    expect(messages).toEqual([]);
    expect(frames.join("\n")).not.toContain(FORM_TEXT_DROPPED.slice(0, 40));
  });

  it("other terminal: the box keeps it below the command, which waits for its own Enter", async () => {
    const { stdin, messages, saved, frames } = await open();
    for (const read of ["/theme\r", "\r", TYPED.slice(0, 9), TYPED.slice(9), "\r"]) {
      stdin.write(read);
      await pause(25);
    }
    await pause(250);
    expect(messages).toEqual([]);
    expect(saved.at(-1)).toBe(`/theme\n${TYPED}\n`);
    stdin.write("\r");
    await vi.waitFor(() => expect(frames.at(-1)).toContain("live preview"));
    await pause(150);
    stdin.write("\u001b");
    await vi.waitFor(() => expect(frames.at(-1)).toContain(`› ${TYPED}`));
    await pause(150);
    expect(messages).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(messages.map((text) => text.trim())).toEqual([TYPED]));
  });

  it("other terminal: what is typed after the waiting command is not a part of it", async () => {
    const { stdin, messages, frames } = await open();
    stdin.write(`/login\r${TYPED}\r`);
    await pause(150);
    expect(frames.at(-1)?.replace(/\s+/gu, " ")).toContain(SECRET_COMMAND_WAITS);
    await pause(1_100);
    for (const key of "more") {
      stdin.write(key);
      await pause(5);
    }
    await pause(300); // an Enter in the same moment is a part of the text
    stdin.write("\r");
    await vi.waitFor(() => expect(frames.at(-1)).toContain("Sign in"));
    await pause(150);
    expect(messages).toEqual([]);
    expect(frames.join("\n").replace(/\s+/gu, " ")).not.toMatch(/\/login ?more/u);
  });

  it("a message before the command is sent", async () => {
    const { stdin, messages, frames } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write(`a message\r/theme\r${TYPED}\r`);
    await pause(250);
    expect(messages).toEqual(["a message"]);
    expect(frames.at(-1)).toContain(TYPED);
  });

  it("goes to the model when the command opened nothing", async () => {
    const { stdin, messages, frames } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/provider list\rfirst\rsecox\x7fnd\r");
    await vi.waitFor(() => expect(messages).toEqual(["first", "second"]));
    expect(frames.join("\n")).not.toContain(FORM_TEXT_DROPPED.slice(0, 40));
  });

  it("after a command that only answered, one more Enter sends it", async () => {
    const { stdin, messages, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/cd ..\rfirst\r");
    await vi.waitFor(() =>
      expect((lastFrame() ?? "").replace(/\s+/gu, " ")).toContain(EARLY_TEXT_KEPT),
    );
    expect(messages).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(messages).toEqual(["first"]));
    stdin.write("second\r");
    await vi.waitFor(() => expect(messages).toEqual(["first", "second"]));
  });

  it("does not send what comes in after a slow drawing", async () => {
    const { stdin, messages, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/setup\r1");
    await pause(20);
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        for (const until = Date.now() + 300; Date.now() < until;); // every timer of the chat is due when this ends
        // The chat reads the terminal two turns of the event loop after it hears about input.
        setImmediate(() =>
          setImmediate(() => {
            stdin.write(`\r${TYPED}\r`);
            resolve();
          }),
        );
      });
    });
    await pause(900);
    expect(messages).toEqual([]);
    expect(lastFrame()).toContain(TYPED);
  });

  it.each([
    ["Esc Esc", ["\x1b", "\x1b"]],
    ["Ctrl-C", ["\x03"]],
    ["Ctrl-U", ["\x15"]],
  ])("%s empties the box: the next message needs one Enter", async (_name, keys) => {
    const { stdin, messages, lastFrame } = await open();
    stdin.write("/setup\r");
    await pause(250);
    stdin.write(TYPED);
    await pause(900);
    for (const key of keys) {
      stdin.write(key);
      await pause(200);
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain(TYPED));
    stdin.write("a message");
    await pause(150);
    stdin.write("\r");
    await vi.waitFor(() => expect(messages).toEqual(["a message"]));
  });

  it("another command that comes together with the first one runs", async () => {
    const { stdin, messages, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/setup\r/theme\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("live preview"));
    expect(messages).toEqual([]);
  });

  it.each(["/setup", "/tools"])(
    "%s: what is typed right after its answer waits for its own Enter",
    async (command) => {
      const { stdin, messages, lastFrame } = await open();
      stdin.write(MARKS_PASTES);
      stdin.write(`${command}\r`);
      await pause(250);
      stdin.write("first\rsecond\r");
      await vi.waitFor(() =>
        expect((lastFrame() ?? "").replace(/\s+/gu, " ")).toContain(EARLY_TEXT_KEPT),
      );
      await pause(900);
      expect(messages).toEqual([]);
      expect(lastFrame()).toContain("second");
      stdin.write("\r");
      await vi.waitFor(() => expect(messages).toEqual(["first\nsecond"]));
    },
  );

  it("an Enter that comes later does not send text that was typed right after the command", async () => {
    const { stdin, messages } = await open();
    stdin.write("/setup\r");
    await pause(250);
    stdin.write(TYPED);
    await pause(900);
    stdin.write("\r");
    await pause(100);
    expect(messages).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(messages).toEqual([TYPED]));
  });

  it.each(["a message", "/cd ..", "/theme dark"])(
    "%s: a message right after it is sent at once",
    async (line) => {
      const { stdin, messages } = await open();
      stdin.write(MARKS_PASTES);
      stdin.write(`${line}\r`);
      await pause(250);
      stdin.write("next\r");
      await vi.waitFor(() => expect(messages.at(-1)).toBe("next"));
    },
  );

  it.each([
    ["/theme", ["do", " ", "not", "\b", "t delete", "\n"], "do not delete"],
    ["/setup", ["do not", " delete"], "do not delete"],
    ["/login", ["my key ", KEY, " is new"], "my key is new"],
  ])(
    "%s on the first screen: the text behind it is in the box once the chat is there",
    async (command, typed, text) => {
      const { messages, saved, frames } = await open({ first: { command, typed } });
      await vi.waitFor(() => expect(saved.at(-1)?.trim()).toBe(text));
      await pause(250);
      expect(messages).toEqual([]);
      expect(frames.join("\n") + saved.join("\n")).not.toContain(KEY);
    },
  );

  it("what is typed at the trust card comes behind it, on a line of its own", async () => {
    const { stdin, lastFrame, messages, saved } = await open({
      trust: true,
      first: { command: "/setup", typed: ["first part"] },
    });
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust/iu));
    stdin.write("second part");
    await pause(300);
    stdin.write("\x1b"); // decide later
    await vi.waitFor(() => expect(saved.at(-1)?.trim()).toBe("first part\nsecond part"));
    expect(messages).toEqual([]);
  });

  it("another command right after the first one runs", async () => {
    const { stdin, lastFrame } = await open();
    stdin.write("/setup\r");
    await pause(250);
    stdin.write("/theme\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/theme/iu));
    expect(lastFrame() ?? "").not.toContain("Not sent");
  });

  it("what is typed after the person closed the form is in the box, also when the chat was busy till then", async () => {
    const { stdin, messages, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/ps\r");
    for (let i = 0; i < 16; i += 1) {
      await pause(50);
      stdin.write("\x1b[B"); // keys all the time, so the chat never saw a pause
    }
    stdin.write("\x1b");
    await pause(50);
    stdin.write("a message\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("a message"));
    expect(messages).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(messages).toEqual(["a message"]));
  });

  it("a message typed after the form was closed is sent at once", async () => {
    const { stdin, messages } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/ps\r");
    await pause(300);
    stdin.write("\x1b");
    await pause(150);
    stdin.write("a message\r");
    await vi.waitFor(() => expect(messages).toEqual(["a message"]));
  });

  it("any other terminal: a pasted text that names such a command inside a sentence stays whole", async () => {
    const { stdin, lastFrame } = await open();
    stdin.write("run /login first\rthen go on\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("then go on"));
  });
});
