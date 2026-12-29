/**
 * A start in a terminal does its work in pieces, and what is typed is read between them. The turns of the event loop are counted, not
 * milliseconds, so a slow machine changes nothing.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatApp, type ChatAppProps } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Which piece of work ran in which turn. */
const ran = new Map<string, number>();
let turn = 0;
let historyReads = 0;
const note = (work: string): void => {
  if (!ran.has(work)) ran.set(work, turn);
};

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));
vi.mock("./slash.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./slash.js")>();
  return {
    ...real,
    allSlashCommandEntries: () => {
      note("the commands");
      return real.allSlashCommandEntries();
    },
    unlistedSlashTokens: () => {
      note("the other names");
      return real.unlistedSlashTokens();
    },
  };
});

vi.mock("./input-history-store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./input-history-store.js")>();
  return {
    ...real,
    fileTuiInputHistoryStore: (...given: Parameters<typeof real.fileTuiInputHistoryStore>) => {
      const store = real.fileTuiInputHistoryStore(...given);
      return {
        ...store,
        load: () => {
          note("the earlier lines");
          historyReads += 1;
          return store.load();
        },
      };
    },
  };
});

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

let counts = true;
let home: string | undefined;
beforeEach(() => {
  ran.clear();
  turn = 0;
  historyReads = 0;
  counts = true;
  const next = (): void => {
    turn += 1;
    if (counts) setImmediate(next);
  };
  setImmediate(next);
});
afterEach(() => {
  counts = false;
  cleanup();
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

function open(props: Partial<ChatAppProps> = {}) {
  const calls: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller = {
    ...createMockTuiController({ schedule: () => {} }),
    start: (given: TuiEventHandlers) => {
      note("the session");
      calls.push("start");
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
    submit: (text: string) => {
      calls.push(`submit ${text}`);
    },
  } as unknown as ChatTuiController;
  note("the first picture");
  const view = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={100}
      rows={30}
      fromTerminal
      env={{ HOME: "/nowhere/turns", OMEGA_HOME: "/nowhere/turns/.omega" }}
      {...props}
    />,
  );
  return { view, calls, started: () => handlers !== undefined };
}

it("the first picture, the session and both lists of commands have a turn each", async () => {
  open();
  await vi.waitFor(() =>
    expect([...ran.keys()].sort()).toEqual([
      "the commands",
      "the first picture",
      "the other names",
      "the session",
    ]),
  );
  const turns = [...ran.values()];
  expect(new Set(turns).size, JSON.stringify([...ran])).toBe(4);
  // The session does not wait for the lists.
  expect([...ran].sort((a, b) => a[1] - b[1]).map(([work]) => work)).toEqual([
    "the first picture",
    "the session",
    "the commands",
    "the other names",
  ]);
});

it("a message that is sent before the session has begun begins it, and goes out once", async () => {
  const { view, calls, started } = open({ initialDraft: "hello" });
  expect(started()).toBe(false);
  view.stdin.write("\r");
  await vi.waitFor(() => expect(calls).toContain("submit hello"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls).toEqual(["start", "submit hello"]);
});

/** A home in which somebody has written before. */
function writtenBefore(): Partial<ChatAppProps> {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-start-turns-")));
  const omega = path.join(home, ".omega");
  mkdirSync(omega, { mode: 0o700 });
  writeFileSync(
    path.join(omega, "chat-input-history.jsonl"),
    ["repair the cart", "run the tests"].map((text) => `${JSON.stringify({ text })}\n`).join(""),
    { mode: 0o600 },
  );
  return { workspaceRoot: home, env: { HOME: home, OMEGA_HOME: omega } };
}

it("the lines of earlier chats are read once, behind the first picture, and Up brings them back", async () => {
  const { view } = open(writtenBefore());
  expect(historyReads).toBe(0);
  await vi.waitFor(() => expect(ran.has("the other names")).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(historyReads).toBe(1);
  expect(ran.get("the earlier lines")).not.toBe(ran.get("the session"));
  view.stdin.write("\u001b[A");
  await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("run the tests"));
});

it("a message that is sent at once stands behind the lines of earlier chats", async () => {
  const { view, calls } = open({ ...writtenBefore(), initialDraft: "hello" });
  view.stdin.write("\r");
  await vi.waitFor(() => expect(calls).toContain("submit hello"));
  for (const line of ["hello", "run the tests", "repair the cart"]) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    view.stdin.write("\u001b[A");
    await vi.waitFor(() =>
      expect((view.lastFrame() ?? "").split("\n").slice(-8).join("\n")).toContain(line),
    );
  }
  expect(historyReads).toBe(1);
});
