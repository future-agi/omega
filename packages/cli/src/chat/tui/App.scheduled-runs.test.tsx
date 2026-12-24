/**
 * `/schedule` tasks in the full-screen chat: the App with the real controller and the workspace's own
 * `.omega/scheduled-tasks.json`. A run starts only once it is saved as taken, so a task runs at most once per due time
 * in however many windows, all tasks of one tick are sent, and a run that a killed window left is named by the next one.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { JsonObject } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import type { ScheduledTask } from "../scheduler.js";
import { FileScheduledTaskStore, resolveScheduledTaskStorePath } from "../scheduler-store.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  createGitTestWorkspace,
  createPressureController,
  type ContextPressureProvider,
  lastUserText,
  runSettleCleanups,
} from "./settle-fixture.test-helper.js";
import type { TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(async () => {
  cleanup();
  await runSettleCleanups();
  vi.unstubAllEnvs();
});

const STATUS = {
  model: "fixture",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;
const once = (id: string, extra: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id,
  prompt: `Describe fixture ${id}.`,
  status: "pending",
  fireCount: 0,
  createdAt: 0,
  trigger: { kind: "once", at: 1 },
  ...extra,
});

async function workspaceWith(tasks: readonly ScheduledTask[]) {
  const root = await createGitTestWorkspace("omega-scheduled-runs-");
  const file = resolveScheduledTaskStorePath(root);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(tasks));
  const saved = (id: string): ScheduledTask | undefined =>
    (JSON.parse(readFileSync(file, "utf8")) as ScheduledTask[]).find((task) => task.id === id);
  return { root, file, saved };
}

async function openWindow(
  root: string,
  prepare?: (provider: ContextPressureProvider) => void,
  trusted = true,
) {
  const { controller, provider } = await createPressureController({
    autoFold: false,
    workspaceRoot: root,
    trusted,
  });
  prepare?.(provider);
  controller.setWorkflowMode?.("direct");
  const ink = render(<ChatApp controller={controller} initialStatus={STATUS} columns={200} />);
  return {
    controller,
    provider,
    stdin: ink.stdin,
    sent: () => provider.requests.map(lastUserText),
    screen: () => (ink.lastFrame() ?? "").replace(/\s+/gu, " "),
    /** Type `/schedule fire-event <name>` and give the screen after it. */
    fireEvent: async (name: string): Promise<string> => {
      const screen = () => (ink.lastFrame() ?? "").replace(/\s+/gu, " ");
      ink.stdin.write(`/schedule fire-event ${name}`);
      await vi.waitFor(() => expect(screen()).toContain(`fire-event ${name}`), WAIT);
      ink.stdin.write("\r");
      await vi.waitFor(() => expect(screen()).toContain(`event "${name}" fired`), WAIT);
      return screen();
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const WAIT = { timeout: 20_000 };
const count = (text: string, part: string): number => text.split(part).length - 1;

it("sends every task that is due in the same tick, one after the other, and a chained task after its first", async () => {
  const { root, saved } = await workspaceWith([
    once("one"),
    once("two"),
    once("after", { status: "waiting", trigger: { kind: "event", event: "task:one" } }),
  ]);
  const window = await openWindow(root);
  await vi.waitFor(
    () =>
      expect(window.sent()).toEqual([
        "Describe fixture one.",
        "Describe fixture two.",
        "Describe fixture after.",
      ]),
    WAIT,
  );
  // Every run has ended: the file holds no mark.
  await vi.waitFor(
    () =>
      expect(["one", "two", "after"].map((id) => saved(id)?.takenBy)).toEqual([
        undefined,
        undefined,
        undefined,
      ]),
    WAIT,
  );
  expect(saved("after")).toMatchObject({ status: "fired", fireCount: 1 });
}, 60_000);

it("runs a due task in one window only, however many windows of the project are open", async () => {
  const { root } = await workspaceWith([once("one")]);
  const windows = [await openWindow(root), await openWindow(root), await openWindow(root)];
  const sent = () => windows.flatMap((window) => window.sent());
  await vi.waitFor(() => expect(sent()).toHaveLength(1), WAIT);
  await sleep(4_500); // two more ticks of each window
  expect(sent()).toEqual(["Describe fixture one."]);
}, 60_000);

it("starts nothing it cannot save, says so once, answers the person, and runs the task once it can save again", async () => {
  const { root, file, saved } = await workspaceWith([
    once("one"),
    once("two"),
    once("deploy", { status: "waiting", trigger: { kind: "event", event: "deploy" } }),
  ]);
  mkdirSync(`${file}.lock`); // no process can take the lock, so nothing can be saved
  const saves = vi.spyOn(FileScheduledTaskStore.prototype, "update");
  try {
    const window = await openWindow(root);
    const notice =
      "scheduled tasks not started: Omega cannot save .omega/scheduled-tasks.json (EISDIR). They start on their own once it can be saved.";
    await vi.waitFor(() => expect(window.screen()).toContain(notice), WAIT);
    await sleep(4_500);
    expect(saves).toHaveBeenCalledTimes(1); // not again at every tick: a pause of 30 seconds
    expect(count(window.screen(), "scheduled tasks not started")).toBe(1);
    expect(window.sent()).toEqual([]);
    window.controller.submit("A typed question.");
    await vi.waitFor(() => expect(window.sent()).toEqual(["A typed question."]), WAIT);

    expect(() => window.controller.cancelScheduledTask!("one")).toThrow(
      "not cancelled: Omega cannot save",
    );
    expect(await window.fireEvent("deploy")).toContain(
      'event "deploy" fired — 1 task(s) start once the schedule can be saved.',
    );

    rmdirSync(`${file}.lock`);
    const later = Date.now() + 31_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    await vi.waitFor(
      () =>
        expect(window.sent()).toEqual([
          "A typed question.",
          "Describe fixture one.",
          "Describe fixture two.",
          "Describe fixture deploy.",
        ]),
      WAIT,
    );
    expect(saved("one")).toMatchObject({ status: "fired", fireCount: 1 });
  } finally {
    vi.restoreAllMocks();
  }
}, 60_000);

it("runs a task that cannot be saved in its own window, and says that it lives only there", async () => {
  const { root, file, saved } = await workspaceWith([once("first")]);
  const window = await openWindow(root);
  await vi.waitFor(
    () => expect([saved("first")?.fireCount, saved("first")?.takenBy]).toEqual([1, undefined]),
    WAIT,
  );
  mkdirSync(`${file}.lock`);
  const { id } = await window.controller.scheduleTask!({
    prompt: "Kept here.",
    trigger: { kind: "once", at: 1 },
  });
  const gone = await window.controller.scheduleTask!({
    prompt: "Cancelled here.",
    trigger: { kind: "event", event: `task:${id}` },
  });
  expect(window.controller.cancelScheduledTask!(gone.id)).toBe(true);
  const notice = `scheduled task ${id} lives only until this window closes, unless it can be saved before then: Omega cannot save .omega/scheduled-tasks.json`;
  await vi.waitFor(() => expect(window.screen()).toContain(notice), WAIT);
  await vi.waitFor(
    () => expect(window.sent()).toEqual(["Describe fixture first.", "Kept here."]),
    WAIT,
  );
  await sleep(4_500); // two more ticks
  expect(window.sent()).toEqual(["Describe fixture first.", "Kept here."]);
  expect(window.screen()).not.toContain("scheduled tasks not started");
}, 60_000);

it("says why nothing starts when the file can no longer be read", async () => {
  const { root, file } = await workspaceWith([
    once("one", { trigger: { kind: "once", at: Date.now() + 3_000 } }),
  ]);
  const window = await openWindow(root);
  window.controller.listScheduledTasks!(); // this window knows the task
  rmSync(file);
  mkdirSync(file); // what stands there now cannot be read as a file
  const notice =
    "scheduled tasks not started: Omega cannot save .omega/scheduled-tasks.json (EISDIR).";
  await vi.waitFor(() => expect(window.screen()).toContain(notice), WAIT);
  expect(window.sent()).toEqual([]);
}, 60_000);

it("names a run whose window was killed, once, and keeps its own mark only while its run goes on", async () => {
  const killed = { pid: spawnSync("true").pid, startedAt: new Date().toISOString() };
  const { root, saved } = await workspaceWith([
    once("lost", { status: "fired", fireCount: 1, takenBy: [killed] }),
    once("one"),
    once("two"),
  ]);
  const window = await openWindow(root);
  const release = window.provider.holdNextTurn();
  await vi.waitFor(() => expect(window.sent()).toEqual(["Describe fixture one."]), WAIT);
  expect(
    count(
      window.screen(),
      "scheduled task lost was cut off: its window closed before the run ended.",
    ),
  ).toBe(1);
  expect(window.screen()).toContain("Its prompt: Describe fixture lost.");
  expect(saved("lost")).not.toHaveProperty("takenBy");
  await sleep(2_500);
  // The running one and the waiting one would be named if this window were killed now.
  expect(saved("one")?.takenBy).toMatchObject([{ pid: process.pid }]);
  expect(saved("two")?.takenBy).toMatchObject([{ pid: process.pid }]);
  release();
  await vi.waitFor(() => expect(window.sent()).toHaveLength(2), WAIT);
  await vi.waitFor(
    () => expect([saved("one")?.takenBy, saved("two")?.takenBy]).toEqual([undefined, undefined]),
    WAIT,
  );
}, 60_000);

it.each([
  ["a signal leaves the mark of the running task", false],
  ["/exit takes it off", true],
] as const)(
  "when the window closes, %s",
  async (_name, person) => {
    const { root, saved } = await workspaceWith([once("one")]);
    const window = await openWindow(root);
    window.provider.holdNextTurn();
    await vi.waitFor(() => expect(window.sent()).toEqual(["Describe fixture one."]), WAIT);
    if (person) {
      window.stdin.write("/exit");
      await vi.waitFor(() => expect(window.screen()).toContain("/exit"), WAIT);
      window.stdin.write("\r");
      await vi.waitFor(() => expect(saved("one")).not.toHaveProperty("takenBy"), WAIT);
    } else {
      window.controller.stop(); // what entry.tsx does on SIGHUP and SIGTERM
      expect(saved("one")?.takenBy).toMatchObject([{ pid: process.pid }]);
    }
  },
  60_000,
);

/** The model of this window first writes a file, which opens a card, for the first prompt or for `prompts` of them. */
function writesFirst(provider: ContextPressureProvider, prompts = 1): void {
  const stream = provider.stream.bind(provider);
  let writes = 0;
  let answered = 0;
  vi.spyOn(provider, "stream").mockImplementation(async function* (request) {
    const asked = request.messages.filter((message) => message.role === "user").length;
    if (writes === prompts || asked <= answered) return yield* stream(request);
    answered = asked;
    writes += 1;
    provider.requests.push(request);
    const content = writes === 1 ? "written\n" : `written ${writes}\n`;
    const args = { path: "out.txt", content };
    const toolCalls = [{ id: `call-${writes}`, name: "file_write", arguments: args }];
    yield { kind: "model.stream.completed", response: { content: "", toolCalls } };
  });
}
type Window = Awaited<ReturnType<typeof openWindow>>;
const cardOpen = (window: Window): boolean => window.screen().includes("esc deny");
async function sayYes(window: Window): Promise<void> {
  await sleep(1_500); // a card takes no key in its first moment
  window.stdin.write("1");
}
/** What the file looks like once this window's process is gone. */
function killedAtTheCard(file: string): void {
  const gone = String(spawnSync("true").pid);
  writeFileSync(
    file,
    readFileSync(file, "utf8").replaceAll(`"pid": ${process.pid}`, `"pid": ${gone}`),
  );
}

it("asks again in one other window when a window was killed at the card, and then runs once", async () => {
  const { root, file, saved } = await workspaceWith([
    once("one", { status: "waiting", trigger: { kind: "event", event: "go" } }),
    once("after", { status: "waiting", trigger: { kind: "event", event: "task:one" } }),
  ]);
  const first = await openWindow(root, writesFirst);
  await vi.waitFor(() => expect(first.controller.fireSchedulerEvent!("go")).toHaveLength(2), WAIT);
  await vi.waitFor(() => expect(cardOpen(first)).toBe(true), WAIT);
  expect(saved("one")?.takenBy).toMatchObject([{ pid: process.pid, asking: true }]);
  first.controller.stop();
  killedAtTheCard(file);

  const others = [await openWindow(root, writesFirst), await openWindow(root, writesFirst)];
  await vi.waitFor(() => expect(others.filter(cardOpen)).toHaveLength(1), WAIT);
  await sleep(4_500); // two more ticks of each window
  expect(others.filter(cardOpen)).toHaveLength(1);
  const asking = others.find(cardOpen)!;
  expect(others.flatMap((window) => window.sent())).toEqual(["Describe fixture one."]);
  expect(existsSync(path.join(root, "out.txt"))).toBe(false);
  await sayYes(asking);
  await vi.waitFor(
    () => expect(readFileSync(path.join(root, "out.txt"), "utf8")).toBe("written\n"),
    WAIT,
  );
  await vi.waitFor(() => expect(asking.sent().at(-1)).toBe("Describe fixture after."), WAIT);
  await vi.waitFor(() => expect(saved("after")).not.toHaveProperty("takenBy"), WAIT);
  expect(saved("one")).toMatchObject({ status: "fired", fireCount: 1 });
  expect(saved("after")).toMatchObject({ status: "fired", fireCount: 1 });
}, 90_000);

it("does not ask again once the card was answered", async () => {
  const { root, file, saved } = await workspaceWith([once("one")]);
  const window = await openWindow(root, writesFirst);
  await vi.waitFor(() => expect(cardOpen(window)).toBe(true), WAIT);
  const release = window.provider.holdNextTurn(); // the model's next request, after the write
  await sayYes(window);
  await vi.waitFor(() => expect(existsSync(path.join(root, "out.txt"))).toBe(true), WAIT);
  expect(saved("one")?.takenBy).toEqual([expect.not.objectContaining({ asking: true })]);
  window.controller.stop();
  killedAtTheCard(file);
  release();
  const next = await openWindow(root);
  await vi.waitFor(() => expect(next.screen()).toContain("scheduled task one was cut off"), WAIT);
  await sleep(2_500);
  expect(next.sent()).toEqual([]);
  expect(saved("one")).toMatchObject({ status: "fired", fireCount: 1 });
}, 60_000);

it("asks again only about the one of two equal prompts that had no answer", async () => {
  const prompt = "Describe both fixtures.";
  const { root, file, saved } = await workspaceWith([
    once("one", { prompt }),
    once("two", { prompt }),
  ]);
  const window = await openWindow(root, (provider) => writesFirst(provider, 2));
  await vi.waitFor(() => expect(cardOpen(window)).toBe(true), WAIT);
  expect(saved("one")?.takenBy).toMatchObject([{ asking: true }]);
  expect(saved("two")?.takenBy).toEqual([expect.not.objectContaining({ asking: true })]);
  await sayYes(window);
  await vi.waitFor(() => expect(saved("two")?.takenBy).toMatchObject([{ asking: true }]), WAIT);
  expect(readFileSync(path.join(root, "out.txt"), "utf8")).toBe("written\n");
  window.controller.stop();
  killedAtTheCard(file);
  const next = await openWindow(root);
  await vi.waitFor(() => expect(next.sent()).toEqual([prompt]), WAIT);
  await sleep(4_500); // two more ticks
  expect(next.sent()).toEqual([prompt]);
  expect(next.screen()).toContain("scheduled task two did not run");
  expect(next.screen()).not.toContain("scheduled task one");
  expect(saved("one")).toMatchObject({ status: "fired", fireCount: 1 });
}, 90_000);

it("leaves the task to the next window when the chat ends at the open card", async () => {
  const { root, saved } = await workspaceWith([once("one")]);
  const window = await openWindow(root, writesFirst);
  await vi.waitFor(() => expect(cardOpen(window)).toBe(true), WAIT);
  window.controller.endScheduledRuns!(); // what /exit does first
  window.controller.stop();
  expect(saved("one")?.takenBy).toMatchObject([{ pid: process.pid, asking: true }]);
}, 60_000);

it("does nothing on a yes that cannot be saved", async () => {
  const { root, file } = await workspaceWith([once("one")]);
  const window = await openWindow(root, writesFirst);
  await vi.waitFor(() => expect(cardOpen(window)).toBe(true), WAIT);
  mkdirSync(`${file}.lock`);
  await sayYes(window);
  await vi.waitFor(
    () => expect(window.screen()).toContain("the scheduled task did not go on: Omega cannot save"),
    WAIT,
  );
  rmdirSync(`${file}.lock`);
  await vi.waitFor(() => expect(window.sent().length).toBeGreaterThan(1), WAIT);
  expect(existsSync(path.join(root, "out.txt"))).toBe(false);
}, 60_000);

const decide = (workspaceRoot: string, decision: "trusted" | "reduced"): void =>
  void recordDirectoryTrustDecision({
    workspaceRoot,
    decision,
    sessionId: "test",
    env: process.env,
  });

it.each([
  ["trusted", false],
  ["no longer trusted", true],
] as const)(
  "a task whose card was open when the folder was %s is not run again by the next window",
  async (_name, trustedBefore) => {
    const { root, saved } = await workspaceWith([]);
    const window = await openWindow(root, writesFirst, trustedBefore);
    const { id } = await window.controller.scheduleTask!({
      prompt: "Write it once.",
      trigger: { kind: "once", at: 1 },
    });
    await vi.waitFor(() => expect(cardOpen(window)).toBe(true), WAIT);
    decide(root, trustedBefore ? "reduced" : "trusted");
    await sleep(2_500); // the next tick goes on with another store
    expect(saved(id)?.takenBy).toMatchObject([{ asking: true }]);
    await sleep(1_500);
    window.stdin.write("\u001b"); // no
    await vi.waitFor(() => expect(saved(id)).not.toHaveProperty("takenBy"), WAIT);
    window.controller.stop();
    const next = await openWindow(root);
    await sleep(8_000); // also after the pause for another window's task
    expect(next.sent()).toEqual([]);
    expect(next.screen()).not.toContain("scheduled task");
    expect(existsSync(path.join(root, "out.txt"))).toBe(false);
  },
  60_000,
);

it("a task made before the folder was trusted still runs here, and says so, when it cannot be saved there", async () => {
  const { root, file, saved } = await workspaceWith([]);
  const window = await openWindow(root, undefined, false);
  const { id } = await window.controller.scheduleTask!({
    prompt: "Kept here.",
    trigger: { kind: "once", at: Date.now() + 5_000 },
  });
  mkdirSync(`${file}.lock`);
  decide(root, "trusted");
  const notice = `scheduled task ${id} lives only until this window closes, unless it can be saved before then: Omega cannot save .omega/scheduled-tasks.json`;
  await vi.waitFor(() => expect(window.screen()).toContain(notice), WAIT);
  expect(window.controller.listScheduledTasks!()).toMatchObject([{ id }]);
  await vi.waitFor(() => expect(window.sent()).toEqual(["Kept here."]), WAIT);
  await sleep(4_500); // two more ticks
  expect(window.sent()).toEqual(["Kept here."]);
  expect(saved(id)).toBeUndefined();
}, 60_000);
