import { describe, expect, it, vi } from "vitest";
import {
  createNoProgressWatch,
  HELPER_STEPS_WITHOUT_NEWS,
  noProgressQuestion,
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

describe("new steps that find nothing", () => {
  const silentShell = (command: string): Step => shell(command, { stdout: "", stderr: "" });
  const past = (index: number): Step =>
    done(
      "file_read",
      { path: "a.txt", offset: 100 + index, limit: 1 },
      {
        path: "a.txt",
        content: "",
        startLine: 100 + index,
        endLine: 99 + index,
        totalLines: 9,
        notice: `offset ${100 + index} is past the end of the file (9 lines).`,
      },
    );
  const search = (index: number): Step =>
    done("grep", { pattern: `word${index}` }, { exitCode: 0, matches: "", matchCount: 0 });
  /**
   * At which steps the model is asked, and at which one the run stops. `says` is what it writes after a question, and it
   * makes `atOnce` steps in one reply.
   */
  function asks(steps: number, step: (index: number) => Step, says = "", atOnce = 1) {
    const watch = createNoProgressWatch();
    const asked: number[] = [];
    for (let index = 0; index < steps; index += 1) {
      if (index > 0 && index % atOnce === 0) watch.heard(asked.length > 0 ? says : "");
      if (watch.record(...step(index))) return { asked, stopped: index + 1, watch };
      if (noProgressQuestion(watch).length > 0) asked.push(index + 1);
    }
    return { asked, stopped: 0, watch };
  }

  it.each<[string, (index: number) => Step]>([
    ["the next part of a file behind its end", past],
    ["another word that is nowhere", search],
    ["another line, with a command", (n) => silentShell(`sed -n ${n}p a.txt`)],
    [
      "a look through several commands",
      (n) => silentShell(`cd src && grep -rn "a|b > ${n}" . 2>/dev/null | head -5; ls old${n}`),
    ],
    ["a search in any case", (n) => silentShell(`grep -ri word${n} src; rg -i w${n}`)],
    ["another search in the web", (n) => done("web_search", { query: `q${n}` }, { results: [] })],
    ["another failure", (n) => failed(`run ${n}`, `The room ${"abcdefghij"[n % 10]}${n} is taken`)],
    ["all of them in turn", (n) => (n % 2 === 0 ? past(n) : search(n))],
  ])("asks after 50 of them, and ends 16 steps later without a word: %s", (_name, step) => {
    const { asked, stopped, watch } = asks(200, step);
    expect({ asked, stopped }).toEqual({ asked: [50], stopped: 66 });
    expect(watch.foundNothing()).toBe(true);
    expect(noProgressReceipt(watch.inARow())).toContain("The last 66 steps brought nothing new");
  });

  it("lets a model go on that says what it looks for, and asks it more and more seldom", () => {
    expect(asks(3_000, search, "The call must be in one of the old modules.")).toMatchObject({
      asked: [50, 250, 1_050],
      stopped: 0,
    });
  });

  it("takes only the next reply for the answer, not a line that the model writes now and then", () => {
    const watch = createNoProgressWatch();
    const asked: number[] = [];
    let step = 1;
    // Words before every fifth step; the reply after the question has none.
    while (!watch.record(...search(step)) && step < 1_000) {
      if (noProgressQuestion(watch).length > 0) asked.push(step);
      step += 1;
      watch.heard(step % 5 === 3 ? "Let me look at the next one." : "");
    }
    expect({ asked, step }).toEqual({ asked: [50], step: 66 });
  });

  it("counts the steps without a word only once the model has read the question", () => {
    // 70 searches in one reply: the question is the first thing that the model hears of them.
    expect(asks(140, search, "It must be in the old modules.", 70)).toMatchObject({ stopped: 0 });
    expect(asks(140, search, "", 70)).toMatchObject({ asked: [50], stopped: 86 });
  });

  it("begins the count anew with one step that finds something", () => {
    const some = (index: number) =>
      index % 49 === 48
        ? done("grep", { pattern: `w${index}` }, { matches: `b.ts:${index}`, matchCount: 1 })
        : search(index);
    expect(asks(2_000, some)).toMatchObject({ asked: [], stopped: 0 });
  });

  it.each<[string, (index: number) => Step]>([
    ["a new file", (n) => silentShell(`cat > p${n}.tsx <<'EOF'\nexport const P${n} = 1;\nEOF`)],
    ["more of a file", (n) => silentShell(`cat >> notes.md <<'EOF'\nchapter ${n}\nEOF`)],
    [
      "a file in a new folder",
      (n) => silentShell(`mkdir -p p${n} && cat > p${n}/a.ts <<'EOF'\nEOF`),
    ],
    ["a file in another folder", (n) => silentShell(`cd app && cat > p${n}.ts <<'EOF'\n${n}\nEOF`)],
    ["a part of a file", (n) => silentShell(`sed -n '${n},${n + 9}p' big.csv > part${n}.csv`)],
    ["some rows of a file", (n) => silentShell(`awk -F, '$1 == ${n}' big.csv > part${n}.csv`)],
    ["a file without its head", (n) => silentShell(`tail -n +2 raw${n}.csv > clean${n}.csv`)],
    ["an older version", (n) => silentShell(`git show HEAD~1:p${n}.ts > p${n}.ts`)],
    [
      "another name",
      (n) => silentShell(`grep -rl old${n} src | xargs sed -i 's/old${n}/new${n}/g'`),
    ],
    ["a change in many files", (n) => silentShell(`find src -exec sed -i 's/a${n}/b/' {} +`)],
    ["files that go", (n) => silentShell(`find build${n} -name '*.map' -delete`)],
    ["a list in a file", (n) => silentShell(`ls src${n} | tee list${n}.txt`)],
    ["a command in a command", (n) => silentShell(`cat "$(make page${n})"`)],
    ["files of awk", (n) => silentShell(`awk '$1 == ${n} {print > "part${n}.csv"}' big.csv`)],
    ["a sorted file", (n) => silentShell(`sort -o s${n}.txt raw${n}.txt`)],
    ["a file without doubles", (n) => silentShell(`uniq raw${n}.txt once${n}.txt`)],
    ["a difference in a file", (n) => silentShell(`git diff --output=d${n}.patch HEAD~${n}`)],
    ["a list of find", (n) => silentShell(`find src${n} -fprintf list${n}.txt '%p'`)],
    ["lines of sed", (n) => silentShell(`sed -n '/x${n}/w out${n}.txt' a.txt`)],
    ["a check", (n) => silentShell(`eslint src/page${n}.ts`)],
    ["a tool that returns nothing", (n) => done("add_row", { n }, null)],
    ["a tool that returns no value", (n) => done("add_row", { n }, undefined)],
    ["a click", (n) => done("browser_click", { ref: `e${n}` }, "")],
    ["a save on a server", (n) => done("mcp__crm__save", { n }, [])],
    ["an empty text of a server", (n) => done("mcp__a__b", { n }, [{ type: "text", text: " " }])],
  ])("never ends work without a word, and asks about it after 500 steps: %s", (_name, step) => {
    expect(asks(3_000, step)).toMatchObject({ asked: [500], stopped: 0 });
    expect(asks(3_000, step, "Page by page.")).toMatchObject({ asked: [500, 2_500], stopped: 0 });
  });

  it("does not end silent work with a few searches in it, long after the question", () => {
    const mixed = (n: number) => (n % 12 === 0 ? search(n) : silentShell(`cp a.txt copy${n}.txt`));
    expect(asks(3_000, mixed)).toMatchObject({ stopped: 0 });
  });

  it.each<[string, (index: number) => Step]>([
    ["an edit", (n) => done("file_edit", { path: `p${n}` }, { replaced: 1 })],
    [
      "a new file",
      (n) => done("file_write", { path: `p${n}` }, { path: `p${n}`, bytesWritten: 4 }),
    ],
    ["a picture", (n) => done("file_read", { path: `p${n}.png` }, { content: "", attached: true })],
    ["a new row", (n) => done("sql_query", { sql: `insert ${n}` }, { rows: [], rowCount: 1 })],
    [
      "a changed row",
      (n) => done("db_execute", { sql: `update ${n}` }, { results: [], changes: 1 }),
    ],
    [
      "a test that fails",
      (n) => shell(`npm test ${n}`, { stdout: `${n} of 90 failed`, stderr: "", exitCode: 1 }),
    ],
  ])("does not take work for nothing: %s", (_name, step) => {
    expect(asks(1_000, step)).toMatchObject({ asked: [], stopped: 0 });
  });

  it("does not count a wait: a look at nothing after each pause", () => {
    const waits = (index: number) =>
      index % 2 === 0
        ? shell("sleep 30", { stdout: "", stderr: "" }, 30_000)
        : silentShell(`grep -c done log${index}`);
    expect(asks(4_000, waits)).toMatchObject({ asked: [], stopped: 0 });
  });

  it("counts the steps that did or found something for the first time", () => {
    const watch = createNoProgressWatch();
    const read = () => watch.record(...done("file_read", { path: "a.txt" }, { content: "one" }));
    read();
    read();
    expect(watch.news()).toBe(1);
    watch.record(...search(1));
    expect(watch.news()).toBe(1);
    watch.record(...done("file_write", { path: "a.txt" }, { path: "a.txt", bytes: 3 }));
    expect(watch.news()).toBe(2);
    // "Wait until the deployment is done": each round asks once more, and the answer stays the same for hours.
    for (let round = 0; round < 3; round += 1)
      watch.record(...shell("sleep 60; curl -s localhost/status", { stdout: "building" }, 60_100));
    expect(watch.news()).toBe(5);
    for (let round = 0; round < 3; round += 1)
      watch.record(...shell("curl -s localhost/status", { stdout: "building" }, 40));
    expect(watch.news()).toBe(6);
  });

  it("asks in words, and ends with words that fit", () => {
    const watch = createNoProgressWatch();
    for (let index = 0; index < 50; index += 1) watch.record(...search(index));
    const [question, ...more] = noProgressQuestion(watch);
    expect(more).toEqual([]);
    expect(question?.content).toContain("Your last 50 steps found nothing. Say in one sentence");
    expect(noProgressQuestion(watch)).toEqual([]);
    watch.heard("");
    let end: ReturnType<typeof noProgressStop>;
    for (let index = 50; end === undefined; index += 1)
      end = noProgressStop(watch, ...search(index));
    expect(end).toMatchObject({ action: "finalize", reason: "no_progress" });
    expect(end.messages[0]?.content).toContain(
      "Your last 66 steps found nothing, so the work stops",
    );
  });
});
