/** Esc twice: the last message stands in the box again, and only what is sent from there takes the place of the old one. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { CHANGES_LAST } from "./change-last.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "stub-model",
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
const ESC = "\u001b";
const ENTER = "\r";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const LAST = { turn: 2, text: "make it blue", files: [] };

const OUT = {
  ok: true,
  note: '"make it blue" and its answer are out of the chat now.',
};

async function open(out: { readonly ok: boolean; readonly note: string } = OUT) {
  const did: string[] = [];
  const mock = createMockTuiController({ schedule: () => {} });
  let to: TuiEventHandlers | undefined;
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={{
        ...mock,
        start: (handlers) => {
          to = handlers;
          return mock.start(handlers);
        },
        submit: (text) => void did.push(`sent ${text}`),
        rewindPoints: () => [{ turn: 1, text: "make a page", files: [] }, LAST],
        takeLastOut: async (message) => {
          did.push(`out ${message.text}`);
          return out;
        },
        replacedMessages: () => (did.length === 0 ? [] : ["make it blue", "make it green"]),
        bringBack: async (nth) => {
          did.push(`back ${nth}`);
          return { ok: true, note: '"make it blue" is back in the chat, with its answer.' };
        },
      }}
      initialStatus={STATUS}
      columns={100}
    />,
  );
  const screen = (): string => lastFrame() ?? "";
  await vi.waitFor(() => expect(screen()).toContain("Ask anything"));
  const row = (role: "user" | "assistant" | "system", text: string): void =>
    to?.onMessage({ id: `${role} ${text}`, role, text });
  row("user", "make a page");
  row("assistant", "The page is there.");
  row("system", "Turn failed in plain words.");
  row("user", "make it blue");
  row("assistant", "It is blue now.");
  await vi.waitFor(() => expect(screen()).toContain("It is blue now."));
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await pause(60);
    }
  };
  const status = (next: Partial<TuiStatus>): void => to?.onStatus(next);
  return { did, screen, press, row, status };
}

describe("Esc twice in an empty box", () => {
  it("brings the message back and says what Enter does, and nothing of the chat goes", async () => {
    const { did, screen, press } = await open();
    await press(ESC);
    expect(screen()).not.toContain(CHANGES_LAST);
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toContain(CHANGES_LAST));
    expect(screen()).toContain("It is blue now.");
    expect(screen().match(/make it blue/gu)).toHaveLength(2); // in the chat and in the box
    expect(did).toEqual([]);
  });

  it("what is sent then takes its place, and a line says so; nothing goes from the screen", async () => {
    const { did, screen, press } = await open();
    await press(ESC, ESC, " and bigger", ENTER);
    await vi.waitFor(() =>
      expect(did).toEqual(["out make it blue", "sent make it blue and bigger"]),
    );
    expect(screen()).toContain("It is blue now.");
    expect(screen()).toContain("Turn failed in plain words.");
    expect(screen()).toContain(OUT.note);
    expect(screen()).toContain("make it blue and bigger");
    expect(screen()).not.toContain(CHANGES_LAST);
    await press("one more", ENTER);
    expect(did.filter((one) => one.startsWith("out"))).toHaveLength(1);
  });

  it("more Esc, an emptied box, a command and a stopped answer take nothing out", async () => {
    const { did, screen, press, status } = await open();
    for (let at = 0; at < 9; at += 1) await press(ESC);
    expect(screen()).toContain("It is blue now.");
    await press("\u0015"); // Ctrl+U
    await vi.waitFor(() => expect(screen()).not.toContain(CHANGES_LAST));
    await press("something new", ENTER);
    await vi.waitFor(() => expect(did).toEqual(["sent something new"]));
    status({ busy: true, statusLabel: "thinking" });
    await press(ESC, ESC, ESC);
    status({ busy: false, statusLabel: "ready" });
    await pause(100);
    expect(did.filter((one) => one.startsWith("out"))).toEqual([]);
  });

  it("another line that Up fetched, and words behind an emptied box, are a new message", async () => {
    const { did, screen, press } = await open();
    await press("an earlier line", ENTER);
    await vi.waitFor(() => expect(did).toEqual(["sent an earlier line"]));
    await press(ESC, ESC);
    await vi.waitFor(() => expect(screen()).toContain(CHANGES_LAST));
    await press("\u001b[A");
    await vi.waitFor(() => expect(screen().match(/an earlier line/gu)).toHaveLength(2)); // in the chat and in the box
    expect(screen()).not.toContain(CHANGES_LAST);
    await press(ENTER);
    await vi.waitFor(() => expect(did).toHaveLength(2));
    expect(did[1]).toBe("sent an earlier line");
    await press(ESC, ESC);
    await vi.waitFor(() => expect(screen()).toContain(CHANGES_LAST));
    await press("\u0015new words", ENTER);
    await vi.waitFor(() => expect(did).toHaveLength(3));
    expect(did[2]).toBe("sent new words");
  });

  it("a command that is sent from there runs as one", async () => {
    const { did, screen, press } = await open();
    await press(ESC, ESC, "\u0015", ESC, ESC);
    await vi.waitFor(() => expect(screen()).toContain(CHANGES_LAST));
    for (const _ of LAST.text) await press("\u007f");
    await press("/keys", ENTER);
    await vi.waitFor(() => expect(screen()).toContain("/keys all shows every key."));
    expect(did).toEqual([]);
    // Now a command stands last: it comes back, as it always did, and is a line of its own.
    await press(ESC, ESC);
    await vi.waitFor(() => expect(screen()).toContain("❯ /keys"));
    expect(screen()).not.toContain(CHANGES_LAST);
  });

  it("when the old one cannot go, the new one is sent behind it, and the chat says so", async () => {
    const note = "Your earlier message stays: Omega still works. This one goes behind it.";
    const { did, screen, press } = await open({ ok: false, note });
    await press(ESC, ESC, "r", ENTER);
    await vi.waitFor(() => expect(did).toEqual(["out make it blue", "sent make it bluer"]));
    expect(screen()).toContain("It is blue now.");
    expect(screen()).toContain(note);
  });

  it("/rewind has the old one as its first line, and one Enter brings it back", async () => {
    const { did, screen, press } = await open();
    await press(ESC, ESC, "r", ENTER);
    await vi.waitFor(() => expect(did).toHaveLength(2));
    await press("/rewind", ENTER);
    await vi.waitFor(() =>
      expect(screen()).toContain('❯ Bring back "make it blue" and its answer'),
    );
    await pause(700);
    await press(ENTER);
    await vi.waitFor(() => expect(did.at(-1)).toBe("back 0"));
    await vi.waitFor(() => expect(screen()).toContain("is back in the chat, with its answer."));
    // The older one stands below the messages.
    await press("/rewind", ENTER);
    await vi.waitFor(() => expect(screen()).toContain("make it green"));
    expect(screen()).toMatch(
      /❯ Bring back "make it blue"[^]*make a page[^]*Bring back "make it green"/u,
    );
    await press("\u001b[B", "\u001b[B", "\u001b[B");
    await pause(700);
    await press(ENTER);
    await vi.waitFor(() => expect(did.at(-1)).toBe("back 1"));
  });
});
