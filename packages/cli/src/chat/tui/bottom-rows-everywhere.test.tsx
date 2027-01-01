import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { RunningProcess } from "../process-registry.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/**
 * What stands at the bottom is there on every screen of the chat: a person looks there for what Omega may do, what runs, how much
 * context is left and which model it is. Whatever is open: in one row at 80 columns, and in two at 40.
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
    processesNow: () => processes,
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
      // What stands between the two ends of a row, and the hairlines of the box, say nothing here.
      .map((line) => line.replace(/^[│ ]*(?:● )?/u, "").replace(/[│ ]+$/u, "").replace(/ [━─·]{6,10}(?= |$)/u, "").replace(/ {2,}/gu, " · "))
      .filter((line) => line.trim() !== "" && !/^─+$/u.test(line));
  await vi.waitFor(() => expect(lines().join("\n")).toMatch(/% (?:of context )?left/u));
  const press = async (keys: string): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { lines, press, handlers: () => handlers! };
}

const FIRST: Readonly<Record<number, string>> = {
  // One row: the place and the model stand before the context, whose long words give way to what runs.
  80: "asks first · npm run dev, 12m · shop · main · Opus 5.6 · 62% left",
  40: "asks first · 1 running · 62% left",
};
const SECOND = "shop · main · Opus 5.6";
/** The row that says what runs. */
const rowAt = (columns: number): -1 | -2 => (columns === 80 ? -1 : -2);

describe.each([80, 40])("the rows at the bottom, %i columns", (columns) => {
  const standThere = async (lines: () => readonly string[], second = SECOND, whole = FIRST[columns]!): Promise<void> => {
    await vi.waitFor(() => {
      if (columns === 80) {
        expect(lines().at(-1)?.replace(" · Down: more", "")).toBe(whole);
        return;
      }
      const [first = "", ...last] = lines().slice(-2);
      // How the list behind the rows opens goes first when there is no room, and while the message is not empty.
      expect(first.replace(" · Down: more", "")).toBe(whole);
      expect(last).toEqual([expect.stringContaining(second)]);
    });
  };

  it("stand under the empty input, and nothing between them and it", async () => {
    const { lines } = await open(columns);
    await standThere(lines);
    const at = rowAt(columns);
    expect(lines().at(at - 1)).toMatch(/^❯ ▍?Ask anything…/u); // the hairline of the box between them is left out above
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
      () => expect(lines().at(rowAt(columns))?.replace(" · Down: more", "")).toBe(FIRST[columns]),
      { timeout: 6_000 },
    );
  });

  it("no longer name a command two seconds after somebody ended it, and say how long it ran itself", async () => {
    const started = { ...SERVER, id: "job_1", startedAt: new Date(Date.now() - 6_000).toISOString() };
    const processes: RunningProcess[] = [started];
    const { lines } = await open(columns, 30, processes);
    await vi.waitFor(() => expect(lines().at(rowAt(columns))).toContain(columns === 80 ? "npm run dev" : "1 running"));
    processes[0] = { ...started, status: "failed" };
    const over = columns === 80 ? /· npm run dev failed after [678]s ·/u : /^asks first(?: \(shift\+tab\))? · 62% left$/u;
    await vi.waitFor(() => expect(lines().at(rowAt(columns))?.replace(/ · Down: more$/u, "")).toMatch(over), { timeout: 2_000 });
  });

  it("name at once what a command of the answer left running", async () => {
    const processes: RunningProcess[] = [];
    const { lines, handlers } = await open(columns, 30, processes);
    handlers().onStatus({ busy: true, statusLabel: "thinking" });
    processes.push(SERVER);
    handlers().onTool({ id: "t1", name: "shell", state: "ok", detail: "npm run dev" });
    await vi.waitFor(() => expect(lines().at(rowAt(columns))).toContain(columns === 80 ? "npm run dev" : "1 running"), { timeout: 300 });
  });

  it("stay beside a question", async () => {
    const { lines, handlers } = await open(columns, 40);
    handlers().onStatus({ busy: true, statusLabel: "thinking" });
    handlers().onApproval({ id: "a-1", command: "npm install", risk: "high" });
    await vi.waitFor(() => expect(lines().join("\n")).toContain("npm install"));
    await standThere(lines, SECOND, columns === 80 ? "asks first · waiting for your answer · 1 running · Opus 5.6 · 62% left" : FIRST[40]);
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
    await vi.waitFor(() => expect(lines().at(rowAt(columns))).toMatch(/95% (?:of context )?left(?: · Down: more)?$/u));
    expect(lines().at(-1)).toContain("Opus 5.6");
  });

  it("stay in a chat that was opened again", async () => {
    const { lines, handlers } = await open(columns);
    handlers().onMessage({ id: "m1", role: "user", text: "what runs here?" });
    handlers().onMessage({ id: "m2", role: "assistant", text: "A shop." });
    await standThere(lines);
  });
});
