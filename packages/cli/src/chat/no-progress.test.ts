import { describe, expect, it, vi } from "vitest";
import {
  createNoProgressWatch,
  HELPER_STEPS_WITHOUT_NEWS,
  noProgressReceipt,
  noProgressStop,
  STEPS_WITHOUT_NEWS,
} from "./no-progress.js";

type Step = Parameters<ReturnType<typeof createNoProgressWatch>["record"]>;

const done = (name: string, args: unknown, content: unknown, tookMs = 0): Step => [
  { name, arguments: args },
  { name, ok: true, content },
  tookMs,
];
const read = (path: string, content: unknown = "the same text"): Step =>
  done("file_read", { path }, content);
const shell = (command: string, content: unknown, tookMs = 0): Step =>
  done("shell", { command }, content, tookMs);
const failed = (command: string, error: string): Step => [
  { name: "shell", arguments: { command } },
  { name: "shell", ok: false, content: null, error },
];

/** The step, counted from 1, at which a run of `steps` stopped; 0 when it went on. */
function stopsAt(steps: number, step: (index: number) => Step, limit = STEPS_WITHOUT_NEWS): number {
  const watch = createNoProgressWatch(limit);
  return (
    Array.from({ length: steps }, (_, index) => watch.record(...step(index))).indexOf(true) + 1
  );
}

describe("a run that goes round in a circle", () => {
  it.each([1, 2, 10])("stops 32 steps after all of its %i steps were done twice", (size) => {
    expect(stopsAt(100, (index) => read(`f${index % size}`))).toBe(2 * size + 32);
  });

  it("stops a helper sooner", () => {
    expect(stopsAt(40, () => read("a"), HELPER_STEPS_WITHOUT_NEWS)).toBe(14);
  });

  it("keeps the number of the stop when more calls come after it", () => {
    const watch = createNoProgressWatch();
    for (let step = 0; step < 34; step += 1) watch.record(...read("a"));
    expect(watch.stopped()).toBe(true);
    expect(watch.record(...read("something new"))).toBe(true);
    expect(noProgressReceipt(watch.inARow())).toContain("The last 32 steps brought nothing new");
  });

  it("tells the model once to end with a last answer", () => {
    const watch = createNoProgressWatch();
    const answers = Array.from({ length: 36 }, () => noProgressStop(watch, ...read("a")));
    expect(answers.slice(0, 33)).toEqual(Array(33).fill(undefined));
    expect(answers[33]).toMatchObject({ action: "finalize", reason: "no_progress" });
    expect(answers[33]?.messages[0]?.content).toContain("Your last 32 steps repeated earlier ones");
    expect(answers[35]).toEqual({ action: "finalize", reason: "no_progress", messages: [] });
  });

  it("takes the same failure for no news, whatever was asked for", () => {
    expect(stopsAt(60, (index) => failed(`run ${index}`, "the sandbox did not start"))).toBe(34);
    const missing = (index: number) =>
      failed("cat", `ENOENT: no such file, open 'src/part${index}/page${index}.ts'`);
    expect(stopsAt(60, missing)).toBe(34);
  });

  it("takes an outcome that the engine gave back from before for no news", () => {
    const old = (index: number) =>
      read(`f${index}`, { ok: true, unchangedSincePriorCall: true, repeated: true });
    expect(stopsAt(60, (index) => (index === 0 ? read("a") : old(index)))).toBe(34);
  });

  it("takes an empty folder for no news, whatever is looked for in it", () => {
    const search = (files: number) => (index: number) =>
      done("code_search", { query: `q${index}` }, { files, hits: 0, matches: [] });
    expect(stopsAt(60, search(0))).toBe(34);
    // A search through files that has no hit is an answer.
    expect(stopsAt(60, search(90))).toBe(0);
  });

  it("takes a look at Omega itself for no news, though every answer differs, and a build by that name for news", () => {
    const status = (name: string) => (index: number) =>
      done(name, {}, { steps: index, recent: [`step ${index}`] });
    expect(stopsAt(60, status("harness_status"))).toBe(34);
    const tools = ["harness_status", "society_status", "organism_status", "task_tree_receipts"];
    expect(stopsAt(60, (index) => status(tools[index % 4]!)(index))).toBe(34);
    expect(stopsAt(60, status("mcp__ci__build_status"))).toBe(0);
    // Between other looks that repeat it does not begin a new count.
    expect(
      stopsAt(90, (index) => (index % 2 === 0 ? status("harness_status")(index) : read("a"))),
    ).toBe(36);
  });

  it("takes the same order again for no news, though each one gets a number of its own", () => {
    const start = (task: string) => (index: number) =>
      done("start_background_task", { task }, { ok: true, id: `bg-${index}` });
    expect(stopsAt(60, start("read the docs"))).toBe(34);
    expect(stopsAt(60, (index) => start(`read page ${index}`)(index))).toBe(0);
  });

  it("takes neither the time of a run nor Omega's own hint for news", () => {
    const run = (index: number) => {
      const stdout = `12 passed\nStart at 20:14:${10 + index}\nDuration 3.${index}s (setup ${index}ms)`;
      return shell("npm test", {
        stdout,
        exitCode: 0,
        durationMs: 3_000 + index,
        startedAt: 1_700_000 + index,
      });
    };
    expect(stopsAt(45, run)).toBe(34);
    const hint = (index: number) =>
      index === 20 ? { hint: "13 read calls so far, keep reading." } : {};
    expect(stopsAt(45, (index) => read("a", { content: "x", ...hint(index) }))).toBe(34);
  });
});

describe("a run that waits", () => {
  it("looks at a long build for a day", () => {
    expect(
      stopsAt(2_880, () => shell("sleep 30; tail -1 build.log", "still building", 30_000)),
    ).toBe(0);
    expect(
      stopsAt(2_880, () =>
        done("shell_output", { jobId: "j1", waitMs: 30_000 }, { output: "" }, 30_000),
      ),
    ).toBe(0);
    expect(stopsAt(2_880, () => shell("sleep 5; tail -1 build.log", "still building", 5_000))).toBe(
      0,
    );
  });

  it("watches a helper that works for an hour without a word", () => {
    const look = done(
      "inspect_background_tasks",
      { id: "bg-1" },
      { status: "running", messages: 3 },
      2_000,
    );
    expect(stopsAt(1_200, () => look)).toBe(0);
    // Looks that do not wait are a circle here too.
    expect(
      stopsAt(60, () => done("inspect_background_tasks", { id: "bg-1" }, { status: "running" }, 5)),
    ).toBe(34);
  });

  it("watches a server for half a day: a wait, then a quick look", () => {
    const wait = shell("sleep 30", { stdout: "", exitCode: 0 }, 30_000);
    const look = shell("curl -s localhost:3000/health", "ok", 40);
    expect(stopsAt(2_880, (index) => (index % 2 === 0 ? wait : look))).toBe(0);
  });

  it("has ten times the patience with steps that take long, and no more", () => {
    expect(stopsAt(400, () => shell("npm run build", "error in main.ts", 40_000))).toBe(2 + 320);
    expect(stopsAt(400, () => shell("npm test", "1 failed", 4_000))).toBe(34);
  });

  it("measures a wait itself when it only hears that a step begins", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(5_000);
    const watch = createNoProgressWatch();
    const step = (id: string, command: string, tookMs: number) => {
      const from = performance.now();
      watch.began(id);
      now.mockReturnValue(from + tookMs);
      watch.record(
        { name: "shell", arguments: { command } },
        { id, name: "shell", ok: true, content: "" },
      );
      return watch.isWaiting();
    };
    expect(step("a", "sleep 10", 10_000)).toBe(true);
    expect(step("b", "curl localhost", 20)).toBe(true); // the look at what it waited for
    expect(step("c", "curl localhost", 20)).toBe(false);
    now.mockRestore();
  });
});

describe("a run that gets on", () => {
  it("has no number of steps", () => {
    expect(stopsAt(5_000, (index) => read(`f${index}`))).toBe(0);
  });

  it("counts anew after one step that brought something", () => {
    expect(stopsAt(400, (index) => read(index % 32 === 0 ? `new ${index}` : "a"))).toBe(0);
  });

  it("may do each of its steps a second time", () => {
    expect(stopsAt(200, (index) => read(`f${index % 100}`))).toBe(0);
  });

  it("works through many files of the same shape, with the same outcome for each", () => {
    const edit = (index: number) =>
      done("file_edit", { path: `src/page${index}.ts` }, { replaced: 1 });
    expect(stopsAt(3_000, edit)).toBe(0);
    expect(
      stopsAt(3_000, (index) => shell(`eslint src/page${index}.ts`, { stdout: "", exitCode: 0 })),
    ).toBe(0);
  });

  it("never stops for an outcome that cannot be read", () => {
    const circle: Record<string, unknown> = {};
    circle.self = circle;
    expect(stopsAt(40, () => read("a", circle))).toBe(0);
  });
});
