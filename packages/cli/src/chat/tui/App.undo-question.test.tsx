/** /undo in the full-screen chat: the question comes first, and the controller changes files only after a yes. */
import { afterEach, expect, it, vi } from "vitest";
import type { UndoPlan } from "../undo-plan.js";
import { ChatApp } from "./App.js";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { LONGEST_DELAY_MS } from "./held-key.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import { createScriptedController } from "./stories/story-helpers.js";
import { submitSlashLine } from "./stories/story-helpers.js";
import type { TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const PLAN: UndoPlan = {
  question: "Take back 3 files of your last message: 2 changed, 1 new?",
  notes: ["what npm install did stays"],
  asks: true,
  takes: true,
  anyway: undefined,
};
/** Every file changed since the message, so there is no plain yes. */
const CHANGED: UndoPlan = {
  question: "a.txt changed since your last message, so /undo leaves it alone. Take back anyway?",
  notes: [],
  asks: true,
  takes: false,
  anyway: "yes (a copy is kept)",
};
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function chat(plan: UndoPlan | undefined, line = "/undo") {
  const undoEdits = vi.fn();
  const controller = createScriptedController({ undoPlan: () => plan, undoEdits });
  const { lastFrame, stdin } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={140} />,
  );
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
  await submitSlashLine(stdin, lastFrame, line);
  const shows = (text: string) => vi.waitFor(() => expect(lastFrame() ?? "").toContain(text));
  return { controller, undoEdits, stdin, frame: () => lastFrame() ?? "", shows };
}
const readable = () => pause(CONSENT_SHORTCUT_ARM_MS + 100);

it("asks with its choices below each other, and Enter takes back exactly what it said", async () => {
  const { undoEdits, stdin, frame, shows } = await chat(PLAN);
  await shows(PLAN.question);
  expect(frame()).toContain("what npm install did stays");
  expect(frame()).toMatch(/^ *❯ Yes *\n +No *\n(?: *\n)? *Enter chooses · Esc no *$/mu);
  expect(undoEdits).not.toHaveBeenCalled();
  await readable();
  stdin.write("\r");
  await vi.waitFor(() => expect(undoEdits.mock.calls).toEqual([[false, PLAN]]));
  await vi.waitFor(() => expect(frame()).not.toContain("❯ Yes"));
});

it("No stands below Yes, and the yes for more below No: Down Down Up Enter takes nothing back, and the chat says so", async () => {
  const { undoEdits, stdin, shows } = await chat({ ...PLAN, anyway: "also notes.txt" });
  await shows("Yes, also notes.txt");
  await promptTakesEnter(); // an Enter soon after the one that sent /undo is asked for once more
  for (const [key, mark] of [[DOWN, "❯ No"], [DOWN, "❯ Yes, also notes.txt"], [UP, "❯ No"]] as const) {
    stdin.write(key);
    await shows(mark);
  }
  stdin.write("\r");
  await shows("Nothing was taken back.");
  expect(undoEdits).not.toHaveBeenCalled();
});

it("Enter takes back no file that changed since, and Up Enter does", async () => {
  const first = await chat(CHANGED);
  await first.shows("❯ No");
  expect(first.frame()).toContain("Yes (a copy is kept)");
  await promptTakesEnter();
  first.stdin.write("\r");
  await first.shows("Nothing was taken back.");
  expect(first.undoEdits).not.toHaveBeenCalled();
  cleanup();
  const second = await chat(CHANGED);
  await second.shows("❯ No");
  await promptTakesEnter();
  second.stdin.write(UP);
  await second.shows("❯ Yes (a copy is kept)");
  second.stdin.write("\r");
  await vi.waitFor(() => expect(second.undoEdits.mock.calls).toEqual([[true, CHANGED]]));
}, 15_000);

it("a held Enter takes back nothing when it is the one that sent /undo, and else once at most", async () => {
  const { undoEdits, stdin, shows } = await chat(PLAN);
  const hold = async (times: number) => {
    for (let at = 0; at < times; at += 1) {
      stdin.write("\r");
      await pause(33);
    }
  };
  await hold(40);
  await shows(PLAN.question);
  expect(undoEdits).not.toHaveBeenCalled();
  await pause(LONGEST_DELAY_MS + 100); // it is let go past the slowest first-repeat delay
  await hold(40);
  expect(undoEdits.mock.calls).toEqual([[false, PLAN]]);
}, 15_000);

it("changes nothing on Esc, says so, and what is typed next is a message again", async () => {
  const { undoEdits, stdin, frame, shows } = await chat(PLAN);
  await shows(PLAN.question);
  await readable();
  stdin.write("\u001b");
  await shows("Nothing was taken back.");
  stdin.write("hello");
  await shows("hello");
  expect(frame()).not.toContain("❯ Yes");
  expect(undoEdits).not.toHaveBeenCalled();
});

it("a message typed at the question goes to the message box", async () => {
  const { undoEdits, stdin, shows } = await chat(PLAN);
  await shows(PLAN.question);
  await readable();
  for (const key of "wait") stdin.write(key);
  await shows("wait");
  await shows("Nothing was taken back.");
  expect(undoEdits).not.toHaveBeenCalled();
});

it("a message that comes in one read goes to the message box, and Enter right behind it sends it", async () => {
  const { controller, undoEdits, stdin, frame, shows } = await chat(PLAN);
  await shows(PLAN.question);
  await readable();
  stdin.write("what is this");
  await shows("Nothing was taken back. What you type is your next message, and Enter sends it.");
  await shows("what is this");
  stdin.write("\r");
  await vi.waitFor(() => expect(controller.submitted.mock.calls.flat()).toContain("what is this"));
  expect(frame()).not.toContain("press Enter again");
  expect(undoEdits).not.toHaveBeenCalled();
});

it("says no when a turn began while the question was open", async () => {
  const { controller, undoEdits, stdin, shows } = await chat(PLAN);
  await shows(PLAN.question);
  await readable();
  controller.fire((handlers) => handlers.onStatus({ busy: true, statusLabel: "agent working" }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  stdin.write("\r");
  await shows("then type /undo again");
  expect(undoEdits).not.toHaveBeenCalled();
});

it.each([
  ["one file of the last message", { ...PLAN, asks: false }, "/undo", [[false]]],
  ["nothing to take back", undefined, "/undo", [[false]]],
  ["--force", PLAN, "/undo --force", [[true]]],
] as const)("asks nothing for %s", async (_what, plan, line, calls) => {
  const { undoEdits, frame } = await chat(plan, line);
  await vi.waitFor(() => expect(undoEdits.mock.calls).toEqual(calls));
  expect(frame()).not.toContain("Take back 3 files");
});
