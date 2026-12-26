import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatSessionSummary } from "../session-controls.js";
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
const EARLIER: ChatSessionSummary = {
  id: "chat-1",
  turns: 3,
  current: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  firstMessage: "What does this project do?",
};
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
      rows={40}
      workspaceRoot={home}
      env={{ OMEGA_HOME: home, HOME: home }}
      version="1.14.2"
      namesLastChat
      {...props}
    />,
  );
  return {
    controller,
    say: (message: TuiMessage) => handlers!.onMessage(message),
    rows: () => (ui.lastFrame() ?? "").split("\n").map((row) => row.trimEnd()),
  };
}
const box = (rows: readonly string[]): number => rows.findIndex((row) => row.startsWith("❯"));

describe("a new chat in a folder with an earlier one", () => {
  it("names it in one row above the message box, which does not move, until the first message", async () => {
    const { rows, say } = chat();
    await vi.waitFor(() => expect(box(rows())).toBeGreaterThan(0));
    const at = box(rows());
    say(SAFETY);
    await vi.waitFor(() => expect(rows()).toContain(ROW));
    expect(box(rows())).toBe(at);
    say({ id: "u-1", role: "user", text: "hello" });
    await vi.waitFor(() => expect(rows()).toContain("❯ hello"));
    expect(rows()).not.toContain(ROW);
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
      expect(first.rows().join("\n")).toContain("What should we do? · /exit leaves"),
    );
    expect(first.controller.listSessions).not.toHaveBeenCalled();
    const later = chat();
    await vi.waitFor(() => expect(later.rows().join("\n")).toContain("What should we do?"));
    expect(later.rows().join("\n")).not.toContain("/exit");
  });
});
