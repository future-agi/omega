import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { bindLiveChatSession } from "../session-switch.js";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/** A chat is closed and opened again: Down, "All steps of this chat", and the steps from before are there. */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ESC = "\u001b";
const ENTER = "\r";
const STATUS = {
  model: "stub-model",
  workspacePath: "/work/shop",
  mode: "default",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
} satisfies TuiStatus;

let home: string | undefined;
afterEach(() => {
  cleanup();
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
});

function open(folder: string, newest = { number: 1, text: "repair the cart" }) {
  let handlers: TuiEventHandlers | undefined;
  const controller = {
    ...createMockTuiController({ schedule: () => {} }),
    start: (given: TuiEventHandlers) => {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
    teamLog: { directory: () => folder, mask: (line: string) => line, newestMessage: () => newest },
  } as unknown as ChatTuiController;
  const view = render(
    <Box width={100}>
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={100}
        rows={40}
        env={{ HOME: home!, OMEGA_HOME: path.join(home!, ".omega") }}
        workspaceRoot={home!}
      />
    </Box>,
  );
  // eslint-disable-next-line no-control-regex
  const screen = (): string => (view.lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
  const press = async (...keys: string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  };
  return { screen, press, close: () => view.unmount(), handlers: () => handlers! };
}

it("shows the steps and the rows below the answers of a chat that was opened again", async () => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-steps-again-")));
  const folder = path.join(home, "tool-output", "chat-one");
  bindLiveChatSession({}, { sessionId: "chat-one", recordId: "record-one" });
  const first = open(folder);
  await vi.waitFor(() => expect(first.handlers()).toBeDefined());
  const h = first.handlers();
  h.onStatus({ busy: true, statusLabel: "thinking" });
  for (const [id, command, output] of [
    ["c1", "ls src", "cart.ts\nbasket.ts"],
    ["c2", "npm test", "Tests  3 passed (3)"],
  ] as const) {
    h.onTool({ id, name: "shell", state: "running", detail: command });
    h.onTool({ id, name: "shell", state: "ok", detail: command, output, summary: "exit 0" });
  }
  h.onMessage({ id: "a-final-1", role: "assistant", text: "The cart works." });
  h.onStatus({ busy: false, statusLabel: "ready" });
  await vi.waitFor(() => expect(first.screen()).toMatch(/The cart works\.\n\n?\s*✓.*tests pass/u));
  // Only this message has steps, and still the list opens and not one step.
  await first.press(DOWN, ENTER);
  await vi.waitFor(() => expect(first.screen()).toMatch(/All steps {3}2.*\n[^]*› +2 .*npm test/u));
  await first.press(ESC, ESC);
  first.close();
  await vi.waitFor(() => expect(existsSync(folder) && readdirSync(folder)).toHaveLength(2));

  const again = open(folder, { number: 2, text: "thanks" });
  await vi.waitFor(() => expect(again.handlers()).toBeDefined());
  const said: readonly TuiMessage[] = [
    { id: "sys-resumed-1", role: "system", text: "↺ resumed chat-one — 2 turns restored." },
    { id: "resumed-1", role: "user", text: "repair the cart" },
    { id: "resumed-2", role: "assistant", text: "The cart works." },
    { id: "resumed-3", role: "user", text: "thanks" },
    { id: "resumed-4", role: "assistant", text: "You are welcome." },
    { id: "sys-note", role: "system", text: "One note after them." },
  ];
  for (const row of said) again.handlers().onMessage(row);
  await vi.waitFor(() => expect(again.screen()).toContain("One note after them."));
  const rows = again.screen();
  expect(rows).toMatch(
    /The cart works\.\n\n?\s*✓.*tests pass[^]*thanks[^]*You are welcome\.[^]*One note/u,
  );
  await again.press(DOWN, ENTER);
  await vi.waitFor(() => expect(again.screen()).toMatch(/All steps {3}2.*\n[^]*› +2 .*npm test/u));
  await again.press(UP, ENTER);
  await vi.waitFor(() =>
    expect(again.screen()).toMatch(/Step 1 · ran.*\n[^]*cart\.ts\n\s*basket\.ts/u),
  );
});

it("keeps nothing of a chat that could not be saved itself", async () => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-steps-none-")));
  const folder = path.join(home, "tool-output", "chat-two");
  bindLiveChatSession({}, { sessionId: "chat-two", recordId: "chat-ephemeral-chat-two" });
  const chat = open(folder);
  await vi.waitFor(() => expect(chat.handlers()).toBeDefined());
  const h = chat.handlers();
  h.onStatus({ busy: true, statusLabel: "thinking" });
  h.onTool({ id: "c1", name: "shell", state: "running", detail: "ls" });
  h.onTool({ id: "c1", name: "shell", state: "ok", detail: "ls", output: "a", summary: "exit 0" });
  h.onMessage({ id: "a-final-1", role: "assistant", text: "One file." });
  h.onStatus({ busy: false, statusLabel: "ready" });
  await vi.waitFor(() => expect(chat.screen()).toContain("One file."));
  chat.close();
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(existsSync(path.join(home, "tool-output"))).toBe(false);
});
