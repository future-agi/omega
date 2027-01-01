import { messageBoxAt } from "./message-box.test-helper.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatSessionSummary } from "../session-controls.js";
import { registerLiveSession } from "../live-sessions.js";
import { bindLiveChatSession, switchLiveChatSession } from "../session-switch.js";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

afterEach(cleanup);

const STATUS = { model: "stand-in", branch: "main", statusLabel: "ready" } as unknown as Parameters<typeof ChatApp>[0]["initialStatus"];
const SAFETY: TuiMessage = { id: "start-safety-1", role: "system", text: "It asks before it changes anything." };
const EARLIER: ChatSessionSummary = { id: "chat-1", turns: 3, current: false, createdAt: "2026-12-01T00:00:00.000Z", firstMessage: "What does this project do?" };
const ROW = "Last chat: What does this project do? · /resume";

function chat(
  props: Partial<Parameters<typeof ChatApp>[0]> = {},
  { isNew = false, listSessions = async () => [EARLIER] as readonly ChatSessionSummary[] } = {},
) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-last-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  if (!isNew)
    writeFileSync(
      path.join(home, "chat-input-history.jsonl"),
      `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", text: "hello" })}\n`,
    );
  let handlers: TuiEventHandlers | undefined;
  const base = createMockTuiController({ schedule: () => {} });
  const controller = {
    ...base,
    listSessions: vi.fn(listSessions),
    start(h: TuiEventHandlers) {
      handlers = h;
      base.start(h);
    },
  };
  const ui = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={100}
      rows={24}
      workspaceRoot={home}
      env={{ OMEGA_HOME: home, HOME: home }}
      version="1.14.2"
      namesLastChat
      {...props}
    />,
  );
  return {
    home,
    controller,
    stdin: ui.stdin,
    say: (message: TuiMessage) => handlers!.onMessage(message),
    rows: () => (ui.lastFrame() ?? "").split("\n").map((row) => row.trim()),
  };
}
const box = (rows: readonly string[]): number => messageBoxAt(rows);

// In a window below 30 rows the last chat is one row; App.last-chats-card.test.tsx has the card.
describe("a new chat in a folder with an earlier one", () => {
  it("names it in one row above the message box, which does not move, until the first message", async () => {
    const { rows, say } = chat();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    const at = box(rows());
    say(SAFETY);
    await vi.waitFor(() => expect(rows()).toContain(ROW));
    expect(box(rows())).toBe(at);
    say({ id: "u-1", role: "user", text: "hello" });
    await vi.waitFor(() => expect(rows().join("\n")).toMatch(/^ *(?:❯ )?hello *│?$/mu));
    expect(rows()).not.toContain(ROW);
  });

  const LEFT = "Not finished: make a quiz page · Enter opens it";
  const OPEN = "Not finished: make a quiz page · Enter goes on";
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const leftInTheMiddle = (props: Parameters<typeof chat>[0] = {}) => {
    const store = {};
    bindLiveChatSession(store, { sessionId: "now", recordId: "r-now" });
    const cut = { ...EARLIER, lastMessage: "now please make a quiz page", wasCutOff: true as const };
    const made = chat(props, { listSessions: async () => [cut] });
    const opened: string[] = [];
    const resumeInterrupted = vi.fn(() => true);
    Object.assign(made.controller, {
      resumeInterrupted,
      loadSessionTranscript: async () => [{ id: "o1", role: "user", text: cut.lastMessage }],
      dispatchSlash: async (line: string) => {
        opened.push(line);
        switchLiveChatSession(store, { sessionId: "chat-1", recordId: "r-1" });
      },
    });
    return { ...made, opened, resumeInterrupted };
  };

  it("opens the chat that was left in the middle with the first Enter, and only a second one goes on there", async () => {
    const { rows, say, stdin, opened, resumeInterrupted } = leftInTheMiddle();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await vi.waitFor(() => expect(rows()).toContain(LEFT));
    stdin.write("\r"); // typed ahead: nobody has read the row yet
    await wait(100);
    expect(opened).toEqual([]);
    await wait(1_200);
    // People press it twice. The chat is open then, and nothing that costs money has begun.
    stdin.write("\r");
    await wait(30);
    stdin.write("\r");
    await vi.waitFor(() => expect(rows()).toContain(OPEN));
    stdin.write("\r");
    await wait(100);
    expect(rows().join("\n")).toMatch(/^ *(?:❯ )?now please make a quiz page *│?$/mu);
    expect(rows()).not.toContain(LEFT);
    expect(opened).toEqual(["/resume chat-1"]);
    expect(resumeInterrupted).not.toHaveBeenCalled();
    await wait(1_200);
    stdin.write("\r");
    await vi.waitFor(() => expect(resumeInterrupted).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(rows()).not.toContain(OPEN));
    expect(opened).toEqual(["/resume chat-1"]);
  });

  it("does nothing while Enter is held, however long", async () => {
    const { rows, say, stdin, opened, resumeInterrupted } = leftInTheMiddle();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    const holds = setInterval(() => stdin.write("\r"), 100);
    say(SAFETY);
    await vi.waitFor(() => expect(rows()).toContain(LEFT));
    await wait(2_000);
    clearInterval(holds);
    expect(opened).toEqual([]);
    await wait(900);
    stdin.write("\r");
    await vi.waitFor(() => expect(rows()).toContain(OPEN));
    const again = setInterval(() => stdin.write("\r"), 100);
    await wait(2_000);
    clearInterval(again);
    expect(resumeInterrupted).not.toHaveBeenCalled();
    expect(rows()).toContain(OPEN);
  }, 20_000);

  it("takes the row away when something else is said in that chat", async () => {
    const { rows, say, stdin, resumeInterrupted } = leftInTheMiddle();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await vi.waitFor(() => expect(rows()).toContain(LEFT));
    await wait(1_300);
    stdin.write("\r");
    await vi.waitFor(() => expect(rows()).toContain(OPEN));
    say({ id: "u-2", role: "user", text: "something else" });
    await vi.waitFor(() => expect(rows().join("\n")).toMatch(/^ *(?:❯ )?something else *│?$/mu));
    expect(rows()).not.toContain(OPEN);
    await wait(1_300);
    stdin.write("\r");
    await wait(100);
    expect(resumeInterrupted).not.toHaveBeenCalled();
  });

  it("does not go on with a chat that another window has open: it is at work there", async () => {
    const { home, rows, say, stdin, opened, resumeInterrupted } = leftInTheMiddle();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await vi.waitFor(() => expect(rows()).toContain(LEFT));
    const other = registerLiveSession({
      sessionId: "chat-1",
      workspace: home,
      surface: "fullscreen",
      pid: process.ppid,
      env: { OMEGA_HOME: home, HOME: home },
    });
    onTestFinished(() => void other.close());
    await wait(1_300);
    stdin.write("\r");
    await vi.waitFor(() => expect(opened).toEqual(["/resume chat-1"]));
    await vi.waitFor(() => expect(rows().join("\n")).toMatch(/^ *(?:❯ )?now please make a quiz page *│?$/mu));
    await wait(1_500);
    expect(rows()).not.toContain(OPEN);
    stdin.write("\r");
    await wait(100);
    expect(resumeInterrupted).not.toHaveBeenCalled();
  }, 20_000);

  it("does nothing on an Enter where the window is too low for the row", async () => {
    const { rows, say, stdin, opened, controller } = leftInTheMiddle({ rows: 14 });
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    say(SAFETY);
    await vi.waitFor(() => expect(controller.listSessions).toHaveBeenCalled());
    await wait(1_400);
    stdin.write("\r");
    await wait(100);
    expect(rows().join("\n")).not.toContain("Not finished");
    expect(opened).toEqual([]);
  });

  it("says nothing, and moves nothing, when there is none, when the list fails, and when the start names a chat", async () => {
    for (const [props, list] of [
      [{}, async () => []],
      [
        {},
        async () => {
          throw new Error("no store");
        },
      ],
      [{ namesLastChat: false }, async () => [EARLIER]],
    ] as const) {
      const { rows, say, controller } = chat(props, {
        listSessions: list as () => Promise<readonly ChatSessionSummary[]>,
      });
      await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
      const at = box(rows());
      say(SAFETY);
      await vi.waitFor(() => expect(rows()).toContain(SAFETY.text));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(rows().join("\n")).not.toContain("Last chat");
      expect(box(rows())).toBe(at);
      if ("namesLastChat" in props) expect(controller.listSessions).not.toHaveBeenCalled();
    }
  });

  it("tells a new person how to leave instead, in the empty box, and nobody else", async () => {
    const first = chat({}, { isNew: true });
    await vi.waitFor(() =>
      expect(first.rows().join("\n")).toContain("try \"explain this codebase\""),
    );
    expect(first.controller.listSessions).not.toHaveBeenCalled();
    const later = chat();
    await vi.waitFor(() => expect(later.rows().join("\n")).toContain("Ask anything"));
    expect(later.rows().join("\n")).not.toContain("/exit");
  });
});
