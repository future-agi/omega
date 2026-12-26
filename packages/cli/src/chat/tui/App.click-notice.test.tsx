import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { lookForFilesIn } from "./answer-files.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** How a click opens a file stands under the first answer that names one, once and never again. */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const STATUS = {
  model: "stub-model",
  workspacePath: "/work/shop",
  branch: "main",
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
const SAID = /Cmd and click opens a file, or its folder\./gu;

let shop: string | undefined;
afterEach(() => {
  cleanup();
  lookForFilesIn(undefined);
  if (shop !== undefined) rmSync(shop, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")("says it once, also in the next chat", async () => {
  shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-click-")));
  writeFileSync(path.join(shop, "report.csv"), "name,price\n");
  const env = { HOME: shop, OMEGA_HOME: path.join(shop, ".omega"), TERM_PROGRAM: "iTerm.app" };
  const openChat = async () => {
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      ...createMockTuiController({ schedule: () => {} }),
      start: (given) => {
        handlers = given;
        given.onStatus({ statusLabel: "ready", busy: false });
      },
    };
    const view = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={100}
        rows={40}
        env={env}
        workspaceRoot={shop!}
      />,
    );
    await vi.waitFor(() => expect(handlers).toBeDefined());
    let at = 0;
    const answer = async (text: string): Promise<string> => {
      handlers!.onMessage({ id: `a-final-${(at += 1)}`, role: "assistant", text });
      await vi.waitFor(() => expect(view.lastFrame()).toContain(text.slice(0, 7)));
      await new Promise((resolve) => setTimeout(resolve, 60));
      return view.lastFrame() ?? "";
    };
    return { answer, close: () => view.unmount() };
  };
  const first = await openChat();
  expect(await first.answer("Two is the answer.")).not.toMatch(SAID);
  expect(await first.answer("Missing is none.csv.")).not.toMatch(SAID);
  expect((await first.answer("Written: report.csv")).match(SAID)).toHaveLength(1);
  expect((await first.answer("Again it is report.csv")).match(SAID)).toHaveLength(1);
  first.close();
  const next = await openChat();
  expect(await next.answer("Written: report.csv")).not.toMatch(SAID);
});
