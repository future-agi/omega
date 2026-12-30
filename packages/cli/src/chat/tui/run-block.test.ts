/** What the running rows say about a command: its time, its last line, and that nothing comes, in every size of window. */
import stringWidth from "string-width";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startToolWait } from "../tool-wait.js";
import { createRunTally, type RunTally, type RunTallyOptions } from "./run-status.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const tally of open.splice(0)) tally.dispose();
  vi.useRealTimers();
});

const open: RunTally[] = [];
function chat(columns = 120, rows = 40, options: RunTallyOptions = {}): RunTally {
  const tally = createRunTally(options);
  open.push(tally);
  tally.fitTo({ columns, rows, calm: false, key: true });
  tally.asked("build the shop");
  tally.status({ busy: true, statusLabel: "thinking" });
  return tally;
}
const runs = (tally: RunTally, id: string, detail: string, name = "shell"): boolean =>
  tally.step({ id, name, state: "running", detail });
const texts = (tally: RunTally): readonly string[] =>
  tally.getSnapshot().rows.map(({ text }) => text);
const live = (tally: RunTally): string =>
  tally.getSnapshot().rows.find(({ first }) => first)?.text ?? "";
const drawn = (tally: RunTally) =>
  tally.getSnapshot().rows.flatMap(({ step }) => (step === undefined ? [] : [step]));
const plain = (
  words: string | readonly (string | { readonly text: string })[] | undefined,
): string =>
  typeof words === "string"
    ? words
    : (words ?? []).map((it) => (typeof it === "string" ? it : it.text)).join("");

it("a command that stops in the middle says how far it came and that nothing comes any more", () => {
  const tally = chat();
  runs(tally, "t", "npm test");
  tally.printing("t", ["test 5 of 9 tests"]);
  vi.advanceTimersByTime(35_000);
  expect(texts(tally).join("\n")).toMatch(
    /Running npm test · 5 of 9 tests, no output for 35s · 35s/u,
  );
});

it("tells several commands apart by their own time and their own last line", () => {
  const tally = chat();
  runs(tally, "a", "bash build.sh");
  vi.advanceTimersByTime(10_000);
  runs(tally, "b", "npm run dev");
  tally.printing("a", ["reading 212 files", `compiling ${"src/cart.js ".repeat(20)}`]);
  vi.advanceTimersByTime(3_000);
  const [head, first, second] = drawn(tally).slice(-3);
  expect(plain(head!.thing)).toBe("2 commands");
  // What is drawn begins with the time: a long line cannot push it out.
  expect(plain(first!.result)).toMatch(/^13s · compiling src\/cart\.js .*…$/u);
  expect(plain(second!.result)).toBe("3s");
});

it("Omega's own work before a command is named, and is no silence of the command", () => {
  const tally = chat();
  const end = startToolWait("not started yet: saving the files here for /rewind");
  try {
    runs(tally, "t", "npm test");
    vi.advanceTimersByTime(30_000);
    expect(texts(tally).join("\n")).not.toContain("no output");
    expect(texts(tally)).toContain("Not started yet: saving the files here for /rewind");
  } finally {
    end();
  }
  vi.advanceTimersByTime(10_000);
  expect(texts(tally).join("\n")).not.toMatch(/no output|Not started/u);
  vi.advanceTimersByTime(12_000);
  expect(texts(tally).join("\n")).toMatch(/no output for 2\ds/u);
});

it("does not call a command silent that runs on another machine: its output is not heard here", () => {
  const tally = chat(120, 40, { remote: true });
  runs(tally, "t", "npm test");
  vi.advanceTimersByTime(45_000);
  expect(texts(tally).join("\n")).toContain("Running npm test");
  expect(texts(tally).join("\n")).not.toContain("no output");
});

it("the time in which the person was asked is no silence of a command", () => {
  const tally = chat();
  runs(tally, "t", "npm test");
  tally.approval("q", false);
  vi.advanceTimersByTime(30_000);
  tally.approvalDone("q");
  vi.advanceTimersByTime(5_000);
  expect(texts(tally).join("\n")).not.toContain("no output");
});

it.each([
  ["web_fetch", "https://shop.example"],
  ["web_search", "rent in the city"],
])("%s says below the live row that no answer comes", (name, detail) => {
  const tally = chat();
  runs(tally, "m", detail, name);
  vi.advanceTimersByTime(15_000);
  expect(texts(tally).join("\n")).not.toContain("No answer");
  vi.advanceTimersByTime(30_000);
  expect(texts(tally).at(-1)).toMatch(/^No answer for 4\ds, still waiting$/u);
});

it.each([
  "shell_output",
  "shell_kill",
  "wait_for_team",
  "python_session",
  "run_orchestration_script",
  "run_task_tree",
  "browser_wait",
  "computer_wait",
  "load_skill",
  "wide_research",
  "view_image",
  "extract_pdf",
  "recall",
  "shop_get_order",
  "society:web_fetch",
  "society:shell",
])("says nothing of %s: nobody hears how far it is", (name) => {
  const tally = chat();
  runs(tally, "m", "42", name);
  vi.advanceTimersByTime(45_000);
  expect(texts(tally).join("\n")).not.toMatch(/no (?:answer|output)/iu);
});

it.each([100, 70, 50])(
  "a low window of %i columns says in the live row what a long command printed last, or that nothing comes",
  (columns) => {
    const tally = chat(columns, 14);
    runs(tally, "t", "./scripts/build-everything.sh --for-all-platforms --with-every-option");
    tally.printing("t", ["compiling src/part4.js"]);
    vi.advanceTimersByTime(8_000);
    expect(live(tally)).toMatch(/^Running .+ · compiling.* · 8s · Esc stops$/u);
    expect(stringWidth(live(tally))).toBeLessThanOrEqual(columns);
    vi.advanceTimersByTime(20_000);
    expect(live(tally)).toMatch(/^Running .+ · no output.* · 28s · Esc stops$/u);
    expect(stringWidth(live(tally))).toBeLessThanOrEqual(columns);
  },
);
