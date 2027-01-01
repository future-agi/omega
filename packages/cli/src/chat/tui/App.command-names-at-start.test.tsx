/**
 * The first moments of the full-screen chat, when its lists of command names still load. A command typed in full
 * must run, never the row a menu shows for it: `/next` is a command of its own and the beginning of `/next-step`,
 * another name of `/now`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { messageBoxText } from "./message-box.test-helper.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

/** The names no menu offers arrive when a case lets them. */
const names = vi.hoisted(() => ({
  gate: Promise.resolve(),
  open: () => {},
  fail: () => {},
  menuRead: 0,
}));
vi.mock("./slash.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./slash.js")>();
  return {
    ...real,
    allSlashCommandEntries: async () => {
      const entries = await real.allSlashCommandEntries();
      names.menuRead += 1;
      return entries;
    },
    unlistedSlashTokens: async () => {
      await names.gate;
      return real.unlistedSlashTokens();
    },
  };
});
/** Never read the developer's real home for saved logins (see App.test.tsx). */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);
beforeEach(() => {
  names.menuRead = 0;
  names.gate = new Promise((resolve, reject) => {
    names.open = resolve;
    names.fail = () => reject(new Error("not loaded"));
  });
});

const STATUS: TuiStatus = {
  model: "fixture-model",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

async function openChat() {
  const sent: string[] = [];
  const controller: ChatTuiController = {
    start: (handlers) => handlers.onStatus({ statusLabel: "ready", busy: false }),
    stop: () => {},
    submit: (text: string) => {
      sent.push(`message: ${text}`);
    },
    interrupt: () => {},
    resolveApproval: () => {},
    dispatchSlash: (line: string) => {
      sent.push(line);
    },
  };
  const { stdin, lastFrame } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={100} />,
  );
  const frame = (): string => lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toContain("Ask anything"));
  await vi.waitFor(() => expect(names.menuRead).toBeGreaterThan(0), { timeout: 20_000 });
  await new Promise((resolve) => setTimeout(resolve, 80)); // the menu list is here, and drawn if it is used
  return { sent, frame, stdin };
}

describe("a command typed in full while the names no menu offers still load", () => {
  it.each([
    ["typed, then Enter", ["/next", "\r"]],
    ["typed and sent in one read", ["/next\r"]],
  ] as const)(
    "%s: runs, and no other command does",
    async (_how, reads) => {
      const { sent, stdin } = await openChat();
      for (const read of reads) {
        stdin.write(read);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      await vi.waitFor(() => expect(sent).toEqual(["/next"]));
      names.open();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(sent).toEqual(["/next"]);
    },
    30_000,
  );

  it("the menu comes with the names: Enter runs the full name, Tab completes the highlighted one", async () => {
    const { sent, frame, stdin } = await openChat();
    stdin.write("/next");
    await vi.waitFor(() => expect(frame()).toContain("/next"));
    expect(frame()).not.toContain("❯ /now ");
    names.open();
    await vi.waitFor(() => expect(frame()).toContain("  /now "));
    expect(frame()).not.toContain("❯ /now ");
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["/next"]));
    stdin.write("/next");
    await vi.waitFor(() => expect(frame()).toContain("  /now "));
    expect(frame()).not.toContain("❯ /now ");
    stdin.write("\t");
    await vi.waitFor(() => expect(messageBoxText(frame())).toBe("/now"));
    expect(sent).toEqual(["/next"]);
  }, 30_000);

  it("the command palette does not wait for the names", async () => {
    const { frame, stdin } = await openChat();
    stdin.write("\x10"); // Ctrl-P
    await vi.waitFor(() => expect(frame()).toMatch(/Commands +1 to \d+ of \d+/u));
    stdin.write("review");
    await vi.waitFor(() => expect(frame()).toContain("❯ /review"));
  }, 30_000);

  it("half a name still runs the highlighted command, also when the names cannot be read", async () => {
    const { frame, stdin } = await openChat();
    names.fail();
    await vi.waitFor(() => expect(frame()).toContain("Loading the command list"));
    stdin.write("/mod");
    await vi.waitFor(() => expect(frame()).toContain("❯ /model"));
  }, 30_000);
});
