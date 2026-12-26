import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { filesOfChat, lookForFilesIn } from "./answer-files.js";
import { createMockTuiController } from "./mock-controller.js";
import { defaultTuiTheme } from "./theme.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import { type BottomListSeams, BottomLists } from "./use-bottom-list.js";

/** Down, "Files of this chat", Enter on a file: its whole path and what can be done with it. Four keys are enough. */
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

it.skipIf(process.platform === "win32")("lists the files of the chat under Down", async () => {
  shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-files-list-")));
  writeFileSync(path.join(shop, "report.csv"), "name,price\n");
  writeFileSync(path.join(shop, "run.sh"), "ls\n");
  const copied: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    ...createMockTuiController({ schedule: () => {} }),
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
        env={{ HOME: shop, OMEGA_HOME: path.join(shop, ".omega"), SSH_TTY: "/dev/pts/1" }}
        workspaceRoot={shop}
        copyToClipboard={(text) => {
          copied.push(text);
          return "clipboard";
        }}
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
  await vi.waitFor(() => expect(handlers).toBeDefined());
  handlers!.onMessage({
    id: "a-final-1",
    role: "assistant",
    text: "I made report.csv and run.sh.",
  });
  await vi.waitFor(() => expect(screen()).toContain("I made report.csv"));
  await press(DOWN);
  await vi.waitFor(() =>
    expect(screen()).toMatch(/All steps of this chat\n {4}Files of this chat\n/u),
  );
  await press(DOWN, ENTER);
  await vi.waitFor(() =>
    expect(screen()).toMatch(/Files of this chat\n {2}❯ report\.csv\n {4}run\.sh\n/u),
  );
  await press(DOWN, ENTER);
  await vi.waitFor(() => expect(screen()).toContain("A file of this kind can run something"));
  await press(ESC);
  // Back in the list the mark stands where it was.
  await vi.waitFor(() => expect(screen()).toMatch(/ {4}report\.csv\n {2}❯ run\.sh\n/u));
  await press(UP, ENTER);
  await vi.waitFor(() =>
    expect(screen()).toMatch(/report\.csv\n\s+\/.*report\.csv\n\s+❯ Copy the path/u),
  );
  await press(ENTER);
  await vi.waitFor(() => expect(copied).toEqual([path.join(shop!, "report.csv")]));
  await vi.waitFor(() => expect(screen()).toContain("Copied."));
});

it.skipIf(process.platform === "win32")(
  "a long path shows its end: the name of the file",
  async () => {
    shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-files-long-")));
    const folder = "a-folder-with-a-long-name/".repeat(4);
    mkdirSync(path.join(shop, folder), { recursive: true });
    writeFileSync(path.join(shop, folder, "prices.csv"), "name,price\n");
    const list = filesOfChat([{ role: "assistant", text: `${folder}prices.csv` }], {
      folders: () => [shop!],
      env: {},
    });
    const pages = [
      { kind: "files", list },
      { kind: "file", file: list.files[0]!, list },
    ] as const;
    for (const page of pages) {
      const seams = {
        theme: defaultTuiTheme,
        columns: 60,
        rows: 30,
        status: STATUS,
      } as unknown as BottomListSeams;
      const view = render(
        <BottomLists
          {...seams}
          tray={{ entries: [] } as never}
          team={{ boards: { boards: [] } } as never}
          page={page}
          turnTo={() => {}}
          fileChoices={() => [{ text: "Open it", run: () => {} }]}
        />,
      );
      expect(view.lastFrame()).toMatch(/…[a-z/-]*name\/prices\.csv\n/u);
      view.unmount();
    }
  },
);
