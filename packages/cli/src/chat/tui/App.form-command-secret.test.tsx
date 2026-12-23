import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  MARKS_PASTES,
  newTerminal,
  open,
  pause,
  removeFolders,
  SECRET_FORM,
  TYPED,
  WAYS,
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

describe.each(SECRET_FORM)("%s and text that comes together with it", (command) => {
  it.each(WAYS)(
    "a terminal that marks pastes, %s: not sent, not shown, not saved",
    async (_name, reads) => {
      const { stdin, messages, saved, frames } = await open();
      stdin.write(MARKS_PASTES);
      for (const read of reads(command)) stdin.write(read);
      await pause(180);
      expect(messages).toEqual([]);
      expect(frames.join("\n")).not.toContain(TYPED);
      expect(saved.join("\n")).not.toContain(TYPED);
      await vi.waitFor(() =>
        expect(frames.join("\n").replace(/\s+/gu, " ")).toContain("Text that followed a command"),
      );
    },
  );

  it.each(WAYS)("any other terminal, %s: not sent, not shown, not saved", async (_name, reads) => {
    const { stdin, messages, saved, frames } = await open();
    for (const read of reads(command)) stdin.write(read);
    await pause(180);
    expect(messages).toEqual([]);
    expect(frames.join("\n")).not.toContain(TYPED);
    expect(saved.join("\n")).not.toContain(TYPED);
    await vi.waitFor(() =>
      expect(frames.join("\n").replace(/\s+/gu, " ")).toContain("Text that followed a command"),
    );
  });
});
