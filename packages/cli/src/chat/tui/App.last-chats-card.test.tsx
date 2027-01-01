import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatSessionSummary } from "../session-controls.js";
import { bindLiveChatSession, switchLiveChatSession } from "../session-switch.js";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

afterEach(cleanup);

const STATUS = { model: "stand-in", branch: "main", statusLabel: "ready" } as unknown as Parameters<
  typeof ChatApp
>[0]["initialStatus"];
const SAFETY: TuiMessage = {
  id: "start-safety-1",
  role: "system",
  text: "It asks before it changes anything.",
};
const DOWN = "\u001b[B",
  UP = "\u001b[A",
  ESC = "\u001b";
const chatOf = (
  id: string,
  day: number,
  more: Partial<ChatSessionSummary> = {},
): ChatSessionSummary => ({
  id,
  turns: day,
  current: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: `2026-01-${String(day).padStart(2, "0")}T10:00:00.000Z`,
  firstMessage: `question ${id}`,
  ...more,
});
const CHATS = [
  chatOf("five", 5),
  chatOf("four", 4, { wasCutOff: true }),
  chatOf("three", 3),
  chatOf("two", 2),
];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function chat(
  props: Partial<Parameters<typeof ChatApp>[0]> = {},
  chats: readonly ChatSessionSummary[] = CHATS,
  wasUsed = true,
) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-card-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(
    path.join(home, "chat-input-history.jsonl"),
    `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", text: "an old message" })}\n`,
  );
  if (wasUsed) mkdirSync(path.join(home, ".omega", "chat-sessions.v2"), { recursive: true });
  const store = {};
  bindLiveChatSession(store, { sessionId: "now", recordId: "r-now" });
  let handlers: TuiEventHandlers | undefined;
  const opened: string[] = [];
  const base = createMockTuiController({ schedule: () => {} });
  const controller = {
    ...base,
    listSessions: vi.fn(async () => chats),
    loadSessionTranscript: async () => [
      { id: "o1", role: "user" as const, text: "what was said there" },
    ],
    dispatchSlash: async (line: string) => {
      opened.push(line);
      switchLiveChatSession(store, { sessionId: line.split(" ")[1]!, recordId: "r-1" });
    },
    start(h: TuiEventHandlers) {
      handlers = h;
      base.start(h);
    },
  };
  const ui = render(
    <ChatApp
      controller={controller as never}
      initialStatus={STATUS}
      columns={100}
      rows={40}
      workspaceRoot={home}
      env={{ OMEGA_HOME: home, HOME: home }}
      version="1.14.2"
      namesLastChat
      {...props}
    />,
  );
  const rows = () => (ui.lastFrame() ?? "").split("\n").map((row) => row.trimEnd());
  return {
    opened,
    controller,
    stdin: ui.stdin,
    say: (message: TuiMessage) => handlers!.onMessage(message),
    rows,
    marked: () =>
      rows()
        .find((row) => /^ *❯ (?:question|All)/u.test(row))
        ?.trim(),
    press: async (...keys: string[]) => {
      for (const key of keys) {
        ui.stdin.write(key);
        await wait(40);
      }
    },
  };
}
const box = (rows: readonly string[]): number =>
  rows.findIndex((row) => row.includes("Ask anything"));

describe("the last chats on the first screen", () => {
  it("are three, with what is known of each, and the way to all; the box stays where it is when they come", async () => {
    const { rows, say, marked } = chat();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    const at = box(rows());
    say(SAFETY);
    await vi.waitFor(() => expect(rows().join("\n")).toContain("Recent chats"));
    expect(box(rows())).toBe(at);
    const text = rows().join("\n");
    expect(text).toMatch(/question five +5 messages .*5 Jan/u);
    expect(text).toMatch(/question four +not finished .*4 Jan/u);
    expect(text).toMatch(/question three +3 messages/u);
    expect(text).not.toContain("question two");
    expect(text).toMatch(/All 4 chats\n *Down: open one of them/u);
    expect(marked()).toBeUndefined(); // the box has the keys
  });

  it("stand below the first words of a full-screen chat, four in one row each, and nothing moves when they come", async () => {
    const { rows, say } = chat({ fullscreen: true });
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    const [at, head] = [box(rows()), rows().findIndex((row) => row.includes("Omega in "))];
    say(SAFETY);
    await vi.waitFor(() => expect(rows().join("\n")).toContain("Recent chats"));
    expect(box(rows())).toBe(at);
    expect(rows().findIndex((row) => row.includes("Omega in "))).toBe(head);
    expect(head).toBe(1);
    expect(rows().join("\n")).toMatch(
      /Recent chats\n.*question five.*\n.*question four.*\n.*question three.*\n.*question two.*\n *All chats\n *Down: open one of them/u,
    );
  });

  it("are marked with Down, and Enter opens the marked one", async () => {
    const { rows, say, press, marked, opened } = chat();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await vi.waitFor(() => expect(rows().join("\n")).toContain("Recent chats"));
    await press(DOWN);
    await vi.waitFor(() => expect(marked()).toContain("question five"));
    expect(rows().join("\n")).toContain("Up and Down move · Enter opens · Esc: back to writing");
    await press(DOWN);
    await vi.waitFor(() => expect(marked()).toContain("question four"));
    await press("\r");
    await vi.waitFor(() => expect(opened).toEqual(["/resume four"]));
    await vi.waitFor(() => expect(rows().join("\n")).toContain("what was said there"));
    expect(rows().join("\n")).not.toContain("Recent chats");
  });

  it("give the keys back: Up on the first, Esc, and every letter, which stands in the box", async () => {
    const { rows, say, press, marked, opened } = chat();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await vi.waitFor(() => expect(rows().join("\n")).toContain("Recent chats"));
    for (const key of [UP, ESC]) {
      await press(DOWN);
      await vi.waitFor(() => expect(marked()).toBeDefined());
      await press(key);
      await vi.waitFor(() => expect(marked()).toBeUndefined());
      expect(box(rows())).toBeGreaterThan(0); // nothing was put into it
      await wait(120);
    }
    await press(DOWN);
    await vi.waitFor(() => expect(marked()).toBeDefined());
    await press("h");
    await vi.waitFor(() => expect(marked()).toBeUndefined());
    await vi.waitFor(() =>
      expect(rows().some((row) => /^ *❯ h▍?/u.test(row))).toBe(true),
    );
    expect(opened).toEqual([]);
  });

  it("say alone what Down does, and only while it does that", async () => {
    const { rows, say, press, marked } = chat();
    const all = () => rows().join("\n");
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    expect(all()).not.toContain("Down: "); // they are looked for
    say(SAFETY);
    await vi.waitFor(() => expect(all()).toContain("Down: open one of them"));
    expect(all()).not.toContain("Down: more");
    const at = box(rows());
    // Up has another meaning in every shell: it brings back what one wrote before. There Down goes on in that.
    await press(UP);
    await vi.waitFor(() => expect(all()).toContain("an old message"));
    expect(all()).not.toContain("Down: ");
    await press(DOWN);
    await vi.waitFor(() => expect(all()).toContain("Down: open one of them"));
    expect([box(rows()), marked()]).toEqual([at, undefined]);
    say({ id: "u-1", role: "user", text: "hello" });
    await vi.waitFor(() => expect(all()).not.toContain("Down: open one of them"));
  });

  it("leave the hint below the box alone where there are none", async () => {
    const { rows, say } = chat({}, [], false);
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(rows().join("\n")).not.toContain("Down: ");
  });

  it("open nothing with an Enter alone, also when the newest one is not finished", async () => {
    const { rows, say, press, opened } = chat({}, [chatOf("nine", 9, { wasCutOff: true })]);
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await vi.waitFor(() => expect(rows().join("\n")).toContain("not finished"));
    await wait(1_300);
    await press("\r");
    await wait(100);
    expect(opened).toEqual([]);
  });

  it("lead on: Enter on the last row opens all chats, and Down after it the list that Down opens elsewhere", async () => {
    const { rows, say, press, marked } = chat({}, [chatOf("nine", 9)]);
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await vi.waitFor(() => expect(rows().join("\n")).toContain("Recent chats"));
    await press(DOWN, DOWN);
    await vi.waitFor(() => expect(marked()).toContain("All chats"));
    await press(DOWN);
    await vi.waitFor(() => expect(rows().join("\n")).toContain("All steps of this chat"));
    await press(ESC);
    await vi.waitFor(() => expect(rows().join("\n")).toContain("Recent chats"));
    await press(DOWN, DOWN);
    await vi.waitFor(() => expect(marked()).toContain("All chats"));
    await press("\r");
    await vi.waitFor(() => expect(rows().join("\n")).not.toContain("Down, then Enter opens one"));
    expect(rows().join("\n")).toContain("question nine");
  });

  it("go with the first message, and are not there in a folder without chats", async () => {
    const { rows, say } = chat();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await vi.waitFor(() => expect(rows().join("\n")).toContain("Recent chats"));
    say({ id: "u-1", role: "user", text: "hello" });
    await vi.waitFor(() => expect(rows().join("\n")).not.toContain("Recent chats"));
    const none = chat({}, [], false);
    await vi.waitFor(() => expect(box(none.rows())).toBeGreaterThan(0));
    const at = box(none.rows());
    none.say(SAFETY);
    await wait(150);
    expect(none.rows().join("\n")).not.toContain("Recent chats");
    expect(box(none.rows())).toBe(at);
  });
});
