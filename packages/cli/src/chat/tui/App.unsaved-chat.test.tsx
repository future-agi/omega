import { messageBoxText } from "./message-box.test-helper.js";
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

/** "Name another place" while a message is half written: the command takes the box alone, and the words come back after it. */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));
vi.mock("../session-saves.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-saves.js")>()),
  copyOfUnsavedChat: () => ({}),
}));

afterEach(cleanup);
const DOWN = "\u001b[B";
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

it("keeps the words that stand in the message box", async () => {
  const commands: string[] = [];
  const sent: string[] = [];
  const controller = {
    ...createMockTuiController({ schedule: () => {} }),
    start: (given: Parameters<ChatTuiController["start"]>[0]) =>
      given.onStatus({ statusLabel: "ready", busy: false }),
    submit: (text: string) => void sent.push(text),
    dispatchSlash: (line: string) => void commands.push(line),
  } as unknown as ChatTuiController;
  const view = render(
    <Box width={100}>
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={40} env={{}} />
    </Box>,
  );
  // eslint-disable-next-line no-control-regex
  const screen = (): string => (view.lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
  const press = async (...keys: string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  };
  await vi.waitFor(() => expect(screen()).toContain("Ask anything"));
  await press("please also change b.txt");
  await press(DOWN);
  await vi.waitFor(() => expect(screen()).toContain("❯ Save a copy elsewhere"));
  await press(ENTER, ENTER);
  await vi.waitFor(() => expect(messageBoxText(screen())).toMatch(/^\/export/u));
  expect(screen()).not.toContain("b.txt/export");
  expect(screen()).toContain("Write the folder for the copy behind /export");
  await press("/media/my stick", ENTER);
  await vi.waitFor(() => expect(commands).toEqual(["/export /media/my stick"]));
  await vi.waitFor(() => expect(messageBoxText(screen())).toMatch(/^please also change b\.txt/u));
  expect(sent).toEqual([]);
});
