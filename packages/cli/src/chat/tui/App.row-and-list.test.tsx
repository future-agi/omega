import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { formatMcpReauthNote } from "../mcp-oauth.js";
import { rowsInFrame } from "./components/list-frame.test-helper.js";
import { ChatApp } from "./App.js";
import { lookForFilesIn } from "./answer-files.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Down and Enter go where the row at the bottom says, whatever stands first in the list under it. */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const DOWN = "\u001b[B";
const ESC = "\u001b";
const ENTER = "\r";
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

let shop: string | undefined;
afterEach(() => {
  cleanup();
  lookForFilesIn(undefined);
  if (shop !== undefined) rmSync(shop, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")(
  "offers the page that was made, and not while a connected tool that wants a new sign-in stands before it",
  async () => {
    shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-row-and-list-")));
    const signedIn: string[] = [];
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      ...createMockTuiController({ schedule: () => {} }),
      reauthMcp: async (name) => {
        signedIn.push(name);
        return { ok: true, note: "Signed in to jira. Its tools work again." };
      },
      start: (given) => {
        handlers = given;
        given.onStatus({ statusLabel: "ready", busy: false });
      },
    };
    const view = render(
      <Box width={100}>
        <ChatApp
          controller={controller}
          initialStatus={STATUS}
          columns={100}
          rows={40}
          env={{ HOME: shop, OMEGA_HOME: path.join(shop, ".omega"), DISPLAY: ":0" }}
          workspaceRoot={shop}
        />
      </Box>,
    );
    // eslint-disable-next-line no-control-regex
    const screen = (): string => (view.lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
    const press = async (key: string): Promise<void> => {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 60));
    };
    await vi.waitFor(() => expect(handlers).toBeDefined());
    handlers!.onStatus({ busy: true, statusLabel: "thinking" });
    writeFileSync(path.join(shop, "quiz.html"), "<!doctype html><title>Quiz</title><p>1 + 1</p>\n");
    const step = { id: "call-1", name: "file_write", detail: "quiz.html" };
    handlers!.onTool({ ...step, state: "running" });
    handlers!.onTool({ ...step, state: "ok", output: "wrote quiz.html" });
    handlers!.onMessage({ id: "a-final-1", role: "assistant", text: "I made quiz.html." });
    handlers!.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });

    // Without a sign-in: the row offers the page, and it is the first line of the list.
    await vi.waitFor(() => expect(screen()).toContain("· Down: open quiz.html"), 20_000);
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toContain("❯ Open quiz.html"));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).not.toContain("❯ Open quiz.html"));

    // With one: the sign-in stands first, so the row does not say that Down opens the page.
    const text = formatMcpReauthNote("jira");
    handlers!.onMessage({ id: "mcp-reauth-1", role: "system", text, signInAgain: "jira" });
    await vi.waitFor(() =>
      expect(screen()).toContain("Press Down, then Enter: your browser opens."),
    );
    await vi.waitFor(() => expect(screen()).not.toContain("Down: open"));
    await press(DOWN);
    await vi.waitFor(() =>
      expect(rowsInFrame(screen()).join("\n")).toMatch(/❯ Sign in to jira again\n *Open quiz\.html\n/u),
    );
    await press(ENTER);
    await vi.waitFor(() => expect(signedIn).toEqual(["jira"]));

    // Signed in: the page is the first line again, and the row says so.
    await vi.waitFor(() => expect(screen()).toContain("Its tools work again."));
    await vi.waitFor(() => expect(screen()).toContain("· Down: open quiz.html"));
  },
  60_000,
);
