import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { RunningProcess } from "../process-registry.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/**
 * The two rows at the bottom stand on every screen of the chat: a person looks there for what Omega may do, what runs, how
 * much context is left and which model it is. Whatever is open, and at 80 and at 40 columns.
 */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "claude-opus-5-6",
  workspacePath: "/work/shop",
  branch: "main",
  mode: "default",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  contextUsed: 76_000,
  contextMax: 200_000,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const SERVER: RunningProcess = {
  id: "sh-1",
  kind: "shell",
  label: "npm run dev",
  status: "running",
  startedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
};

async function open(columns: number, rows = 30, processes: readonly RunningProcess[] = [SERVER]) {
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    ...createMockTuiController({ schedule: () => {} }),
    start(h) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false, bgTasks: 1 });
    },
    listProcesses: () => processes,
  };
  const view = render(
    <Box width={columns}>
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={columns}
        rows={rows}
        env={{}}
      />
    </Box>,
  );
  const lines = (): readonly string[] =>
    // eslint-disable-next-line no-control-regex
    (view.lastFrame() ?? "")
      .replace(/\u001b\[[0-9;]*m/gu, "")
      .split("\n")
      .filter((line) => line.trim() !== "");
  await vi.waitFor(() => expect(lines().join("\n")).toMatch(/% (?:context )?left/u));
  const press = async (keys: string): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { lines, press, handlers: () => handlers! };
}

const FIRST: Readonly<Record<number, string>> = {
  80: "  asks first · npm run dev, 12m · 62% context left",
  40: "  asks first · 1 running · 62% left",
};
const SECOND = "  shop, main · Opus 5.6";

describe.each([80, 40])("the rows at the bottom, %i columns", (columns) => {
  const standThere = async (lines: () => readonly string[], second = SECOND): Promise<void> => {
    await vi.waitFor(() => {
      const [first = "", ...last] = lines().slice(-2);
      // How the list behind the rows opens goes first when there is no room, and while the message is not empty.
      expect(first.replace(/ · Down: more$/u, "")).toBe(FIRST[columns]);
      expect(last).toEqual([expect.stringContaining(second)]);
    });
  };

  it("stand under the empty input, and nothing between them and it", async () => {
    const { lines } = await open(columns);
    await standThere(lines);
    expect(lines().at(-2)?.endsWith(" · Down: more")).toBe(columns === 80);
    expect(lines().at(-3)).toBe("❯ ▍What should we do?");
  });

  it("stay while Omega works", async () => {
    const { lines, handlers } = await open(columns);
    handlers().onStatus({ busy: true, statusLabel: "thinking" });
    handlers().onTool({ id: "t1", name: "read_file", state: "running", detail: "src/config.ts" });
    await standThere(lines);
  });

  it("names what a command of the answer leaves running, while Omega still works", async () => {
    const processes: RunningProcess[] = [];
    const { lines, handlers } = await open(columns, 30, processes);
    handlers().onStatus({ busy: true, statusLabel: "thinking" });
    processes.push(SERVER);
    handlers().onTool({ id: "t1", name: "shell", state: "ok", detail: "npm run dev" });
    handlers().onTool({ id: "t2", name: "shell", state: "running", detail: "npm test" });
    await vi.waitFor(
      () => expect(lines().at(-2)?.replace(/ · Down: more$/u, "")).toBe(FIRST[columns]),
      { timeout: 6_000 },
    );
  });

  it("stay beside a question", async () => {
    const { lines, handlers } = await open(columns, 40);
    handlers().onStatus({ busy: true, statusLabel: "thinking" });
    handlers().onApproval({ id: "a-1", command: "npm install", risk: "high" });
    await vi.waitFor(() => expect(lines().join("\n")).toContain("npm install"));
    await standThere(lines);
  });

  it("stay while the menu is open", async () => {
    const { lines, press } = await open(columns, 40);
    await press("/");
    await vi.waitFor(() => expect(lines().join("\n")).toMatch(/\/model|Choose|All/u));
    await standThere(lines);
  });

  it("stay after the chat was made shorter, with the new number", async () => {
    const { lines, handlers } = await open(columns);
    handlers().onStatus({ contextUsed: 10_000 });
    await vi.waitFor(() => expect(lines().at(-2)).toMatch(/95% (?:context )?left(?: · Down: more)?$/u));
    expect(lines().at(-1)).toContain(SECOND);
  });

  it("stay in a chat that was opened again", async () => {
    const { lines, handlers } = await open(columns);
    handlers().onMessage({ id: "m1", role: "user", text: "what runs here?" });
    handlers().onMessage({ id: "m2", role: "assistant", text: "A shop." });
    await standThere(lines);
  });
});
