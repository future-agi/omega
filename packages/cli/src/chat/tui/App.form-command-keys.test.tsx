import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FORM_TEXT_DROPPED, KEY_LEFT_OUT } from "./form-command.js";
import {
  cleanup,
  KEY,
  MARKS_PASTES,
  newTerminal,
  open,
  pause,
  removeFolders,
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

describe("a key that comes right after a command", () => {
  describe("a key that is typed early", () => {
    const key = KEY;
    it.each([
      ["/setup", 0, false],
      ["/setup", 450, false],
      ["/tools", 250, false],
      ["/login", 0, true],
      ["/login", 700, true],
      ["/model anthropic", 0, false],
      ["/model", 0, true],
      ["/connect github", 0, false],
    ])(
      "%s, %d ms later: is in no box",
      async (command, gap, card) => {
        for (const reads of [
          [`${key}\r`],
          [key.slice(0, 3), key.slice(3, 9), key.slice(9), "\r"],
          [...key],
        ]) {
          newTerminal();
          const { stdin, messages, saved, frames, unmount } = await open();
          stdin.write(MARKS_PASTES);
          stdin.write(`${command}\r`);
          await pause(gap);
          for (const read of reads) {
            stdin.write(read);
            await pause(2);
          }
          // The sign-in menu takes a pasted key for its own key field, which hides it.
          if (card) await pause(900);
          else
            await vi.waitFor(() =>
              expect(frames.join("\n").replace(/\s+/gu, " ")).toContain(
                FORM_TEXT_DROPPED.slice(0, 40),
              ),
            );
          await pause(150);
          if (card) stdin.write("\x1b");
          await pause(150);
          expect(messages).toEqual([]);
          expect(frames.at(-1)).not.toContain(key.slice(-6));
          expect(saved.at(-1) ?? "").not.toContain(key.slice(-6));
          expect(saved.join("\n")).not.toContain(key);
          // The list of models has its own search field.
          if (command !== "/model") expect(frames.join("\n")).not.toContain(key);
          unmount();
        }
      },
      20_000,
    );
  });

  it.each(
    ["/model", "/model anthropic", "/provider add", "/login"].flatMap((command) =>
      [20, 100].map((gap) => [command, gap] as const),
    ),
  )(
    "other terminal: a key %s + %d ms is in no box, and Enter sends nothing",
    async (command, gap) => {
      for (const typed of [KEY, "correcthorsebattery"]) {
        if (typed !== KEY && gap > 40) continue; // the form is there, and takes it
        if (typed !== KEY && command === "/model anthropic") continue; // it has a key, so no form comes
        newTerminal();
        const { stdin, messages, saved, frames, unmount } = await open();
        stdin.write(`${command}\r`);
        await pause(gap);
        stdin.write(typed);
        await pause(900);
        stdin.write("\x1b");
        await pause(250);
        stdin.write("\r");
        await pause(150);
        expect(messages).toEqual([]);
        expect(saved.join("\n")).not.toContain(typed);
        expect(frames.at(-1)).not.toContain(typed);
        // The list of models has its own search field.
        if (command !== "/model") expect(frames.join("\n")).not.toContain(typed);
        unmount();
      }
    },
    20_000,
  );

  it.each(["setup", "login"] as const)(
    "a key at the first-run %s card is in no box; a sentence is",
    async (card) => {
      for (const reads of [[KEY], [KEY.slice(0, 9), KEY.slice(9)]]) {
        newTerminal();
        const { stdin, messages, saved, frames, unmount } = await open({ card });
        for (const read of reads) stdin.write(read);
        await pause(900);
        expect(messages).toEqual([]);
        expect(saved.at(-1) ?? "").toBe("");
        expect(saved.join("\n") + frames.join("\n")).not.toContain(KEY);
        unmount();
      }
      newTerminal();
      const { stdin, saved } = await open({ card });
      stdin.write("please look at the tests");
      await vi.waitFor(() => expect(saved.at(-1)).toBe("please look at the tests"));
    },
    20_000,
  );

  it.each([
    ["/setup", 0, 150],
    ["/setup", 300, 90],
  ])(
    "%s, then after %d ms a word and a key, one letter every %d ms: no box has the key",
    async (command, wait, gap) => {
      const { stdin, messages, saved, frames } = await open();
      stdin.write(MARKS_PASTES);
      stdin.write(`${command}\r`);
      await pause(wait);
      for (const letter of ["m", "y", " ", ...KEY.slice(0, 5), "x", "\x7f", ...KEY.slice(5)]) {
        stdin.write(letter);
        await pause(gap);
      }
      await vi.waitFor(() =>
        expect(frames.join("\n").replace(/\s+/gu, " ")).toContain(KEY_LEFT_OUT.slice(0, 40)),
      );
      await pause(300);
      expect(messages).toEqual([]);
      expect(saved.at(-1)?.trim()).toBe("my");
      expect(frames.at(-1)).not.toContain(KEY.slice(-2));
      expect(saved.join("\n") + frames.join("\n")).not.toContain(KEY);
    },
    15_000,
  );

  it("a log pasted into a long message that was begun early stays", async () => {
    const log = `node@sha256:${"0f8fad5bd9cb469fa16570867728950e".repeat(2)} failed`;
    const { stdin, messages, lastFrame, frames, saved } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/setup\r");
    await pause(250);
    for (const letter of "say why it fails: ") {
      stdin.write(letter);
      await pause(30);
    }
    await pause(1_500);
    stdin.write(`\x1b[200~${log}\x1b[201~`);
    await pause(300);
    expect(saved.at(-1)).toBe(`say why it fails: ${log}`);
    expect(lastFrame() ?? "").toContain("say why it fails: node@sha256");
    expect(frames.join("\n")).not.toContain(FORM_TEXT_DROPPED.slice(0, 40));
    stdin.write("\r"); // it was begun right after /setup, so it takes a second Enter
    await pause(100);
    stdin.write("\r");
    await vi.waitFor(() => expect(messages).toEqual([`say why it fails: ${log}`]));
  });

  it.each(["/setup", "/connect github"])(
    "%s: only the key is left out of a sentence",
    async (command) => {
      for (const reads of [[`my key ${KEY} is new`], [...`my key ${KEY} is new`]]) {
        newTerminal();
        const { stdin, messages, saved, frames, unmount } = await open();
        stdin.write(MARKS_PASTES);
        stdin.write(`${command}\r`);
        await pause(250);
        for (const read of reads) {
          stdin.write(read);
          await pause(20);
        }
        await pause(900);
        expect(saved.at(-1)?.trim()).toBe("my key is new");
        expect(saved.join("\n") + frames.join("\n")).not.toContain(KEY);
        expect(frames.join("\n").replace(/\s+/gu, " ")).toContain(KEY_LEFT_OUT.slice(0, 40));
        expect(messages).toEqual([]);
        unmount();
      }
    },
    15_000,
  );

  it("a key typed much later is in the box, as any text", async () => {
    const { stdin, lastFrame } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/setup\r");
    await pause(1_000);
    for (const letter of KEY) {
      stdin.write(letter);
      await pause(5);
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(KEY));
  });
});
