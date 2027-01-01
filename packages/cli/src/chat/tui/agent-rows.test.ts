import { describe, expect, it } from "vitest";
import {
  agentStateOf,
  type Job,
  jobAt,
  type JobsNow,
  MADE_UP_AT,
  madeUpJobs,
} from "./agent-groups.js";
import {
  type AgentRow,
  boxSays,
  boxSaysOfMarked,
  chooseRows,
  inRoom,
  laidRow,
  agentDoes,
  helperElapsed,
  humanAgentName,
  humanAgentNames,
  liveWords,
  rowsWanted,
  longestName,
  rowPieces,
  rowsKept,
  type RowsAsked,
  whoNeedsYou,
  withoutFolders,
} from "./agent-rows.js";
import { insideMargins } from "./page.js";
import { cells } from "./team-cells.js";
import type { TeamHelper } from "./team-rows.js";

const asked = (jobs: readonly Job[], most: number, more: Partial<RowsAsked> = {}): RowsAsked => ({
  jobs,
  most,
  now: MADE_UP_AT,
  hasRightSide: false,
  ...more,
});
const words = (row: AgentRow, columns: number, longest = 0): string =>
  laidRow(rowPieces(row, columns, longest))
    .map(({ text }) => text)
    .join("");
const draw = (
  jobs: readonly Job[],
  columns: number,
  rows: number,
  more: Partial<RowsAsked> = {},
): readonly string[] =>
  chooseRows(asked(jobs, rowsKept(rows, true), more)).rows.map((row) => words(row, columns));
const scene = (name: Parameters<typeof madeUpJobs>[0]): JobsNow => madeUpJobs(name);

/** `job` with this agent in need of a yes. */
function withNeed(job: Job, name: string, what: string, seconds = 12): Job {
  const agents = [...job.agents()].map(
    (helper): TeamHelper =>
      helper.name === name
        ? { ...helper, steps: [], needs: { id: "card", what, at: MADE_UP_AT - seconds * 1000 } }
        : helper,
  );
  const { numbers } = job;
  return {
    ...job,
    numbers: { ...numbers, needsYou: 1, working: numbers.working - 1 },
    agents: () => agents,
  };
}

describe("how many rows are kept", () => {
  it("goes by the height of the window alone, and is one where the terminal scrolls by itself", () => {
    expect([15, 16, 23, 24, 29, 30, 39, 40, 61].map((rows) => rowsKept(rows, true))).toEqual([
      0, 1, 1, 3, 3, 5, 5, 6, 6,
    ]);
    expect([15, 24, 61].map((rows) => rowsKept(rows, false))).toEqual([0, 1, 1]);
  });
});

describe("the words of the rows", () => {
  it("says two swarms, a workflow and a command as the picture for 120x34 does", () => {
    expect(draw(scene("two swarms").jobs, 120, 34)).toEqual([
      "checkout             swarm of 5      4 working    make the checkout fast and safe                    1 of 5 done",
      "  search                             working      Searching for fetch(                                       46s",
      "languages            swarm of 12     8 working    german: Reading src/text/de.json                  1 of 12 done",
      "release check        workflow        1 working    tests: Running npm test                      2 of 5 steps done",
      "npm start            command         running      localhost:3000                                             35m",
    ]);
  });

  it("says the same in 80x24 in three rows, the last of them for what has no row", () => {
    expect(draw(scene("two swarms").jobs, 80, 24)).toEqual([
      "checkout         4 working   mail: Reading src/mail.js       1 of 5 done",
      "languages        8 working   german: Reading de.json        1 of 12 done",
      "and 2 more                   release check, npm start",
    ]);
  });

  it("shows whom it can of a large swarm: who needs you by name, then its parts", () => {
    expect(draw(scene("300").jobs, 120, 34)).toEqual([
      "whole shop           swarm of 300    31 working   look at every part of the shop       187 of 300 done, 3 failed",
      "  rates                              needs you    Wants to open ecb.europa.eu/rates                          41s",
      "  safety                             9 working    58 of 80 done",
      "  speed                              8 working    45 of 70 done",
      "npm start            command         running      localhost:3000                                             35m",
    ]);
    expect(draw(scene("300").jobs, 80, 24)).toEqual([
      "whole shop       31 working                    187 of 300 done, 3 failed",
      "  rates          needs you   Wants to open ecb.europa.eu/rates       41s",
      "npm start        running     localhost:3000                          35m",
    ]);
  });

  it("shows the step of a plan that runs and the next ones", () => {
    expect(draw(scene("plan").jobs, 120, 34)).toEqual([
      "create the game      plan            1 working    five steps, one after the other              2 of 5 steps done",
      "  Write the game                     working      Reading src/map.js                                         28s",
      "  Check it                           waiting",
      "  Bring it together                  waiting",
    ]);
  });

  it("says after the end how each ended, and who failed and why", () => {
    expect(draw(scene("all done").jobs, 120, 34)).toEqual([
      "checkout             swarm of 5      done         tax: The table never changes                       5 of 5 done",
      "languages            swarm of 12     1 failed     greek failed: No answer from Anthropic           11 of 12 done",
      "release check        workflow        done         publish: Version 2.4.0 is ready              5 of 5 steps done",
    ]);
  });

  it("is never wider than the window and never cuts a word, a state or a number", () => {
    for (const name of ["two swarms", "300", "plan", "all done"] as const)
      for (const columns of [30, 40, 50, 60, 72, 80, 99, 100, 120, 160, 200, 260])
        for (const rows of [16, 24, 34, 50])
          for (const row of chooseRows(asked(scene(name).jobs, rowsKept(rows, true))).rows) {
            const line = words(row, columns);
            expect(cells(line), `${name} ${columns}: ${line}`).toBeLessThanOrEqual(
              insideMargins(columns),
            );
            expect(line).not.toContain("…");
            if (row.state !== undefined) expect(line).toContain(row.state.words);
          }
  });

  it("takes the folders off a file before any word goes, and leaves an address whole", () => {
    expect(withoutFolders("german: Reading src/text/de.json")).toBe("german: Reading de.json");
    expect(withoutFolders("Wants to open https://example.com/price-rules")).toBe(
      "Wants to open https://example.com/price-rules",
    );
    expect(inRoom(["Reading src/text/de.json", "Reading de.json"], 16)).toBe("Reading de.json");
    expect(inRoom(["look at every part of the shop"], 26)).toBe("look at every part");
    expect(inRoom(["Reading"], 4)).toBe("");
    expect(inRoom(["Write the game"], 10)).toBe("Write");
  });

  it("leaves out what is done when only its first word has room", () => {
    const [first, ...others] = scene("two swarms").jobs;
    const job = { ...first!, now: { who: "Tests", does: "Searching for *.test.js" } };
    for (const columns of [58, 60, 62, 64])
      expect(draw([job, ...others], columns, 20)[0]).not.toMatch(/Searching(?! for \*)/u);
  });

  it("draws nothing that a name could say to the terminal, and no mark of the person", () => {
    const { jobs } = scene("two swarms");
    const [first] = jobs;
    const [row] = draw([{ ...first!, name: "❯ yes \u001b[2J", about: "a\nb" }], 120, 16);
    expect(row).not.toMatch(/[❯\u001b\n]/u);
  });

  it("says why fewer work than were asked for", () => {
    const [first] = scene("two swarms").jobs;
    const job = { ...first!, numbers: { ...first!.numbers, all: 24, waiting: 19, asked: 200 } };
    expect(draw([job], 120, 34)[0]).toContain("You asked for 200, the job has 24 parts");
    expect(draw([job], 80, 24)[0]).toContain("asked 200, has 24 parts");
  });
});

describe("which rows stand there", () => {
  const { jobs } = scene("two swarms");
  const needs = [
    withNeed(jobs[0]!, "security", "https://example.com/price-rules"),
    ...jobs.slice(1),
  ];

  it("gives who needs you a row, whatever is open, and says at the job how many others work", () => {
    const { open } = needs[0]!;
    for (const more of [{}, { opened: open }, { hasRightSide: true }]) {
      const [job, agent] = draw(needs, 120, 34, more);
      expect(job).toContain("3 working");
      expect(agent).toMatch(
        /^ {2}security +needs you +Wants to open example\.com\/price-rules +12s$/u,
      );
    }
  });

  it("keeps the name of a swarm whole at 80 and 60 columns, and what it does gives way", () => {
    const jobs = scene("two swarms").jobs.map((job, at) =>
      at === 0 ? { ...job, name: "Make the checkout" } : job,
    );
    for (const columns of [80, 60]) {
      const { rows } = chooseRows(asked(jobs, 3));
      const lines = rows.map((row) => words(row, columns, longestName(rows)));
      expect(lines[0]).toMatch(/^Make the checkout +4 working/u);
      for (const line of lines) expect(cells(line)).toBeLessThanOrEqual(columns);
    }
  });

  it("says it at the job itself where no row is left", () => {
    expect(draw(needs, 80, 24)[0]).toBe(
      "checkout         1 needs you security wants to open a page   1 of 5 done",
    );
  });

  it("names nobody who works while the list at the right does", () => {
    const rows = chooseRows(asked(needs, 6, { hasRightSide: true })).rows;
    expect(rows.map(({ name }) => name)).toEqual([
      "checkout",
      "security",
      "languages",
      "release check",
      "npm start",
    ]);
    // Without that list the free row goes to who works: nobody may be named nowhere.
    expect(chooseRows(asked(needs, 6)).rows).toHaveLength(6);
  });

  it("says `you are here` at the open job and gives its rows to another one", () => {
    const { open } = jobs[0]!;
    const rows = draw(jobs, 120, 34, { opened: open });
    expect(rows[0]).toMatch(/make the checkout fast and safe +you are here$/u);
    expect(rows[1]).toMatch(/^languages/u);
    expect(rows[2]).toMatch(/^ {2}spanish +working/u);
  });

  it("shows at most one that failed", () => {
    const job = scene("300").jobs[0]!;
    const { parts: _parts, ...whole } = job;
    const rows = chooseRows(asked([whole], 6)).rows;
    expect(rows.filter(({ state }) => state?.is === "failed")).toHaveLength(1);
    expect(rows.filter(({ state }) => state?.is === "needs you")).toHaveLength(1);
    expect(rows).toHaveLength(6);
  });

  it("puts what has ended behind `and 2 more` before what goes on", () => {
    const over = scene("all done").jobs.map((job) => ({ ...job, id: `over ${job.id}` }));
    const rows = chooseRows(asked([...over, jobs[0]!], 3)).rows;
    expect(rows.map(({ name }) => name)).toEqual([expect.any(String), "checkout", "and 2 more"]);
    expect(rows[1]!.state?.is).toBe("working");
  });

  it("has one row for everything in a low window", () => {
    expect(draw(needs, 60, 20)).toEqual([
      expect.stringMatching(/^checkout +1 needs you .*and 3 more$/u),
    ]);
    expect(chooseRows(asked(needs, 1)).rows[0]!.opens).toBe("all");
  });

  it("opens the job, the agent, the command, or all of them", () => {
    const now = scene("two swarms");
    const rows = chooseRows(asked(now.jobs, 5)).rows;
    expect(jobAt(now, rows[0]!.opens as never)?.name).toBe("checkout");
    expect(rows[1]!.opens).toMatchObject({ agent: [...now.jobs[0]!.agents()][0]!.id });
    expect(rows.at(-1)!.opens).toEqual({ task: "shell:made-up" });
  });
});

describe("an agent keeps its row", () => {
  const helper = (name: string, begunAt: number, endedAt?: number): TeamHelper => {
    const [one] = [...scene("two swarms").jobs[0]!.agents()];
    return {
      ...one!,
      id: name,
      name,
      begunAt,
      handedAt: begunAt,
      ...(endedAt === undefined ? {} : { end: "done", endedAt, sentence: "ok", steps: [] }),
    } as TeamHelper;
  };
  const jobOf = (agents: readonly TeamHelper[]): Job => {
    const base = scene("two swarms").jobs[0]!;
    const count = (is: string): number => agents.filter((one) => agentStateOf(one) === is).length;
    return {
      ...base,
      agents: () => agents,
      numbers: {
        ...base.numbers,
        all: agents.length,
        working: count("working"),
        done: count("done"),
      },
    };
  };

  it("until it ends, then says `done` for a second, and only then gives its place away", () => {
    const at = MADE_UP_AT;
    const first = chooseRows(asked([jobOf([helper("b", at - 2000), helper("a", at - 3000)])], 3));
    expect(first.rows.map(({ name }) => name)).toEqual(["checkout", "b", "a"]);
    // A newer one takes nobody's row.
    const agents = [helper("c", at), helper("b", at - 2000, at), helper("a", at - 3000)];
    const second = chooseRows(asked([jobOf(agents)], 3, { now: at, before: first.held }));
    expect(second.rows.map(({ name, state }) => `${name} ${state!.is}`)).toEqual([
      "checkout working",
      "b done",
      "a working",
    ]);
    const soon = chooseRows(asked([jobOf(agents)], 3, { now: at + 900, before: second.held }));
    expect(soon.rows[1]!.name).toBe("b");
    const third = chooseRows(asked([jobOf(agents)], 3, { now: at + 1000, before: soon.held }));
    expect(third.rows.map(({ name }) => name)).toEqual(["checkout", "c", "a"]);
  });
});

describe("one that failed", () => {
  it("has its row for a second, also when the next one fails meanwhile", () => {
    const { parts: _parts, ...job } = scene("300").jobs[0]!;
    const failed = [...job.agents()].filter((one) => agentStateOf(one) === "failed");
    const only = (agents: readonly TeamHelper[]): Job => ({
      ...job,
      agents: () => agents,
      numbers: { ...job.numbers, needsYou: 0, failed: agents.length },
    });
    const [a, b] = [failed[0]!, failed[1]!];
    const first = chooseRows(asked([only([a])], 6));
    const name = (rows: readonly AgentRow[]): string | undefined =>
      rows.find(({ state }) => state?.is === "failed")?.name;
    const second = chooseRows(
      asked([only([b, a])], 6, { now: MADE_UP_AT + 400, before: first.held }),
    );
    expect(name(second.rows)).toBe(a.name);
    expect(
      name(
        chooseRows(asked([only([b, a])], 6, { now: MADE_UP_AT + 1000, before: second.held })).rows,
      ),
    ).toBe(b.name);
  });
});

describe("a row that has just come", () => {
  it("is not taken by one that failed: that one waits until it has stood for a second, and then the oldest goes", () => {
    const { parts: _parts, ...job } = scene("300").jobs[0]!;
    const all = [...job.agents()];
    const failed = all.find((one) => agentStateOf(one) === "failed")!;
    const [a, b, c] = all.filter((one) => agentStateOf(one) === "working") as [
      TeamHelper,
      TeamHelper,
      TeamHelper,
    ];
    const of = (agents: readonly TeamHelper[]): Job => ({
      ...job,
      agents: () => agents,
      numbers: { ...job.numbers, needsYou: 0, failed: agents.includes(failed) ? 1 : 0, working: 2 },
    });
    const at = MADE_UP_AT;
    const first = chooseRows(asked([of([a])], 3, { now: at - 5000 }));
    const second = chooseRows(asked([of([b, a])], 3, { now: at, before: first.held }));
    expect(second.rows.map(({ name }) => name).slice(1)).toEqual([a.name, b.name]);
    // One of them has stood long enough: it goes, not the new one.
    const third = chooseRows(
      asked([of([failed, b, a])], 3, { now: at + 200, before: second.held }),
    );
    expect(third.rows.map(({ name }) => name).slice(1)).toEqual([failed.name, b.name]);
    // Both are new: the failure waits.
    const fresh = chooseRows(asked([of([c, b])], 3, { now: at }));
    const early = chooseRows(asked([of([failed, c, b])], 3, { now: at + 200, before: fresh.held }));
    expect(early.rows.map(({ name }) => name).slice(1)).toEqual([c.name, b.name]);
    expect(
      chooseRows(asked([of([failed, c, b])], 3, { now: at + 1000, before: early.held })).rows[1]!
        .name,
    ).toBe(failed.name);
  });

  it("stays when another one below the same job fails and somebody new begins", () => {
    const { parts: _parts, ...job } = scene("300").jobs[0]!;
    const all = [...job.agents()];
    const [a, b, c] = all.filter((one) => agentStateOf(one) === "working") as [
      TeamHelper,
      TeamHelper,
      TeamHelper,
    ];
    const lost = {
      ...a,
      end: "failed",
      endedAt: MADE_UP_AT,
      steps: [],
      reason: "no",
    } as unknown as TeamHelper;
    const of = (agents: readonly TeamHelper[], failed: number): Job => ({
      ...job,
      agents: () => agents,
      numbers: { ...job.numbers, needsYou: 0, failed, working: 2 },
    });
    const first = chooseRows(asked([of([a, b], 0)], 3));
    const second = chooseRows(
      asked([of([c, lost, b], 1)], 3, { now: MADE_UP_AT + 200, before: first.held }),
    );
    expect(second.rows.map(({ name }) => name).slice(1)).toEqual([a.name, b.name]);
  });
});

describe("a long run by chance", () => {
  it("never has more rows than there are, none twice, none under a second, and always says who failed at last", () => {
    const { parts: _parts, ...job } = scene("300").jobs[0]!;
    const [one] = [...job.agents()].filter((helper) => agentStateOf(helper) === "working");
    let seed = 7;
    const chance = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 60; round += 1) {
      const agents: { id: string; end?: "done" | "failed"; endedAt?: number }[] = [];
      let before: ReturnType<typeof chooseRows>["held"] | undefined;
      const since = new Map<string, number>();
      const most = 2 + Math.floor(chance() * 5);
      for (
        let now = MADE_UP_AT, step = 0;
        step < 60;
        step += 1, now += 200 + Math.floor(chance() * 800)
      ) {
        if (chance() < 0.5) agents.unshift({ id: `a${round}-${step}` });
        for (const agent of agents)
          if (agent.end === undefined && chance() < 0.15)
            Object.assign(agent, { end: chance() < 0.2 ? "failed" : "done", endedAt: now });
        const all = agents.map(
          (agent) => ({ ...one!, name: agent.id, steps: [], ...agent }) as unknown as TeamHelper,
        );
        const count = (is: string): number =>
          all.filter((helper) => agentStateOf(helper) === is).length;
        const asks: Job = {
          ...job,
          agents: () => all,
          numbers: {
            ...job.numbers,
            all: all.length,
            needsYou: 0,
            waiting: 0,
            working: count("working"),
            done: count("done"),
            failed: count("failed"),
          },
        };
        const { rows, held } = chooseRows(
          asked([asks], most, { now, ...(before === undefined ? {} : { before }) }),
        );
        before = held;
        const ids = rows.map(({ id }) => id);
        expect(ids.length).toBeLessThanOrEqual(most);
        expect(new Set(ids).size).toBe(ids.length);
        for (const [id, at] of since)
          if (!ids.includes(id)) {
            expect(now - at, id).toBeGreaterThanOrEqual(1000);
            since.delete(id);
          }
        for (const id of ids) if (!since.has(id)) since.set(id, now);
      }
    }
  });
});

describe("the words beside the rows", () => {
  const { jobs } = scene("two swarms");
  it("in the box: what Down does, who needs you, what Enter does", () => {
    const rows = chooseRows(asked(jobs, 5)).rows;
    expect(boxSays(rows)).toBe("Down: open one");
    expect(boxSaysOfMarked(rows[2]!)).toBe("Enter opens languages · Esc: back to writing");
    const needs = chooseRows(
      asked([withNeed(jobs[0]!, "security", "https://example.com/x"), ...jobs.slice(1)], 5),
    ).rows;
    expect(boxSays(needs)).toBe("security needs you · Down");
    expect(whoNeedsYou(needs)?.name).toBe("security");
    expect(boxSaysOfMarked(chooseRows(asked(jobs, 3)).rows[2]!)).toBe(
      "Enter shows all · Esc: back to writing",
    );
  });

  it("in the live row: calm without repeating the swarm name and counts shown beside the chat", () => {
    expect(liveWords(jobs.slice(0, 1), MADE_UP_AT)).toBe("Waiting for the agents");
    expect(liveWords(jobs.slice(0, 1), MADE_UP_AT, 80)).toBe("Waiting for the agents");
    expect(liveWords(jobs.slice(0, 1), MADE_UP_AT, 60)).toBe("Waiting for the agents");
    expect(liveWords(jobs.slice(0, 2), MADE_UP_AT)).toBe("Waiting for the agents");
    expect(liveWords(jobs.slice(0, 3), MADE_UP_AT)).toBe("Waiting for the agents");
    expect(liveWords(scene("all done").jobs, MADE_UP_AT)).toBeUndefined();
    const { working, ...rest } = jobs[0]!.numbers;
    expect(
      liveWords([{ ...jobs[0]!, numbers: { ...rest, working: 0, waiting: working } }], MADE_UP_AT),
    ).toBe("4 agents wait for their turn");
  });
});

describe("speed", () => {
  it("chooses the rows of a thousand agents without going through all of them at each change", () => {
    const [job] = scene("two swarms").jobs;
    const [one] = [...job!.agents()];
    let asks = 0;
    const agents = function* (): Generator<TeamHelper> {
      for (let at = 0; at < 1000; at += 1) {
        asks += 1;
        yield { ...one!, id: `h${at}`, name: `agent ${at}` };
      }
    };
    const many: Job = { ...job!, agents, numbers: { ...job!.numbers, all: 1000, working: 1000 } };
    const first = chooseRows(asked([many], 6));
    asks = 0;
    chooseRows(asked([many], 6, { before: first.held }));
    expect(asks).toBeLessThan(20);
  });
});

describe("human role names, live activity, and adaptive height", () => {
  const jobs = scene("two swarms").jobs;
  it("turns bare code filenames into crisp human names while leaving plain names alone", () => {
    expect(humanAgentName("physics.js")).toBe("Physics");
    expect(humanAgentName("vehicle-dynamics.ts")).toBe("Vehicle dynamics");
    expect(humanAgentName("src/auth/index.ts")).toBe("Auth");
    expect(humanAgentName("HUD.ts")).toBe("HUD");
    expect(humanAgentName("checkout")).toBe("checkout");
    expect(humanAgentName("price check 12")).toBe("price check 12");
  });

  it("shows Thinking during an open model request instead of a stale finished step", () => {
    const [sample] = jobs[0]!.agents();
    const { end: _end, endedAt: _endedAt, ...running } = sample!;
    const thinking = {
      ...running,
      asks: { is: "sent" as const, at: MADE_UP_AT - 12_000 },
      steps: running.steps.map((step) => ({ ...step, endedAt: MADE_UP_AT - 40_000 })),
    };
    expect(agentDoes(thinking, MADE_UP_AT)[0]).toBe("Thinking");
  });

  it("sizes rowsWanted strictly to the visible rows needed with zero dead padding", () => {
    expect(rowsWanted([], 6)).toBe(0);
    expect(rowsWanted([jobs[0]!], 6)).toBeLessThanOrEqual(6);
    expect(rowsWanted([jobs[3]!], 6)).toBe(1);
    expect(boxSays(chooseRows(asked(jobs, 5)).rows, true)).toBe("Down: agents");
  });
});

describe("helperElapsed, humanAgentName, and narrow below-box polish", () => {
  it("helperElapsed works with handedAt-only helpers and respects queued state", () => {
    const {
      end: _end,
      endedAt: _endedAt,
      begunAt: _begunAt,
      queued: _queued,
      ...base
    } = [...scene("two swarms").jobs[0]!.agents()][0]!;
    const working = {
      ...base,
      id: "h1",
      name: "physics.js",
      task: "physics",
      handedAt: 10_000,
      heardAt: 55_000,
      steps: [],
      asking: new Map(),
      changed: new Set<string>(),
      teams: [],
    };
    expect(helperElapsed(working, 55_000)).toBe("45s");
    expect(helperElapsed(working, undefined)).toBeUndefined();
    expect(helperElapsed({ ...working, end: "done", endedAt: 52_000 }, undefined)).toBe("42s");
    expect(helperElapsed({ ...working, end: "failed", endedAt: 40_000 }, undefined)).toBe("30s");
    expect(helperElapsed({ ...working, queued: true }, 55_000)).toBeUndefined();
    expect(humanAgentName("Write instruments")).toBe("Instruments");
    expect(humanAgentName("Write the SQLite")).toBe("SQLite");
    expect(humanAgentName("the session layer")).toBe("Session layer");
    expect(humanAgentName("order ticket with")).toBe("Order ticket");
    expect(humanAgentName("fail-closed HTTP")).toBe("Fail-closed HTTP");
    expect(humanAgentName("HTTP/1.1")).toBe("HTTP/1.1");
    expect(humanAgentName("server log")).toBe("server log");
    expect(humanAgentName("polish")).toBe("polish");
    // Do not strip a verb followed by `and`, keep trailing `in`/`on`, and preserve colliding sibling names.
    expect(humanAgentName("Build and test")).toBe("Build and test");
    expect(humanAgentName("Write and verify")).toBe("Write and verify");
    expect(humanAgentName("sign in")).toBe("sign in");
    expect(humanAgentName("log on")).toBe("log on");
    expect(humanAgentName("Write tests", ["Write tests", "Build tests"])).toBe("Write tests");
    expect(humanAgentName("Build tests", ["Write tests", "Build tests"])).toBe("Build tests");
    const disambiguated = humanAgentNames(["Write tests", "Build tests", "Write physics"]);
    expect(disambiguated.get("Write tests")).toBe("Write tests");
    expect(disambiguated.get("Build tests")).toBe("Build tests");
    expect(disambiguated.get("Write physics")).toBe("Physics");
    expect(
      agentDoes({ ...working, name: "hash-chained", task: "Write the hash-chained ledger" }),
    ).toEqual(["Starting"]);
  });

  it("omits repeated job-name prefix in narrow below-box when child rows stand below", () => {
    const [checkout] = scene("two swarms").jobs;
    const repeated = {
      ...checkout!,
      name: "Make Neon District",
      about: "Make Neon District realistic: every part is a module that game.js imports.",
    };
    const [top = ""] = draw([repeated], 120, 34);
    expect(top).toContain("Make Neon District");
    expect(top).not.toContain("Make Neon District realistic");
  });

  it("keeps distinct original names in chooseRows when two agents would shorten to the same label", () => {
    const [checkout] = scene("two swarms").jobs;
    const [sample] = [...checkout!.agents()];
    const { end: _e, endedAt: _ea, queued: _q, ...running } = sample!;
    const helpers = [
      { ...running, id: "a1", name: "Write tests", task: "Write tests" },
      { ...running, id: "a2", name: "Build tests", task: "Build tests" },
      { ...running, id: "a3", name: "Write physics", task: "Write physics" },
    ];
    const swarm: Job = {
      ...checkout!,
      numbers: {
        ...checkout!.numbers,
        all: 3,
        working: 3,
        done: 0,
        waiting: 0,
        failed: 0,
        needsYou: 0,
      },
      agents: () => [...helpers].reverse(),
    };
    const chosen = chooseRows(asked([swarm], 6));
    const names = chosen.rows.filter((r) => r.isBelow).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["Write tests", "Build tests", "Physics"]));
  });
});
