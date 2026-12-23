import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asSpendTeam,
  createOutputEstimate,
  createSpendQueue,
  createSpendScale,
  createWorkClock,
  expectedInputTokens,
  withinWorkTime,
  type SpendLimit,
  type SpendStep,
} from "./spend-queue.js";

/** A budget of `limit` whose calls are told what they really cost when they end. */
function budget(limit: number) {
  const queue = createSpendQueue();
  let spent = 0;
  const of: SpendLimit = { limit, spent: () => spent };
  const started: string[] = [];
  const refused: string[] = [];
  const running = new Map<string, () => void>();
  const ask = (name: string, amount: number, step: Partial<SpendStep> = {}): void => {
    const go = (end: () => void): void => {
      started.push(name);
      running.set(name, end);
    };
    const refusal = () => (spent >= limit ? new Error("budget reached") : undefined);
    try {
      const place = queue.start({ holds: [{ of, amount }], refusal, ...step });
      if (place instanceof Promise) place.then(go, () => refused.push(name));
      else go(place);
    } catch {
      refused.push(name);
    }
  };
  const end = async (name: string, cost: number): Promise<void> => {
    spent += cost;
    running.get(name)!();
    running.delete(name);
    await Promise.resolve();
    await Promise.resolve();
  };
  return { queue, of, ask, end, started, refused, spent: () => spent };
}

describe("the spend queue", () => {
  it("lets a step wait for room and starts it once a call cost less than it held", async () => {
    const b = budget(100);
    b.ask("a", 60);
    b.ask("b", 60);
    expect(b.started).toEqual(["a"]);
    expect(b.queue.waiting()).toBe(1);
    await b.end("a", 10);
    expect(b.started).toEqual(["a", "b"]);
    expect(b.queue.held(b.of)).toBe(60);
    await b.end("b", 5);
    expect(b.queue.held(b.of)).toBe(0);
    expect(b.refused).toEqual([]);
  });

  it("starts a step that finds nothing in flight, whatever it is expected to cost", async () => {
    const b = budget(100);
    b.ask("big", 5_000);
    expect(b.started).toEqual(["big"]);
    b.ask("next", 5_000);
    expect(b.queue.waiting()).toBe(1);
    await b.end("big", 99);
    expect(b.started).toEqual(["big", "next"]);
  });

  it("refuses every waiting step at once when the budget is reached", async () => {
    const b = budget(100);
    b.ask("a", 90);
    for (const name of ["b", "c", "d"]) b.ask(name, 90);
    await b.end("a", 100);
    expect(b.started).toEqual(["a"]);
    expect(b.refused).toEqual(["b", "c", "d"]);
    expect(b.queue.waiting()).toBe(0);
    b.ask("late", 1);
    expect(b.refused).toEqual(["b", "c", "d", "late"]);
  });

  it("starts steps in the order they asked, and no smaller one passes one without room", async () => {
    const b = budget(100);
    b.ask("a", 70);
    b.ask("large", 60);
    b.ask("small", 10);
    expect(b.started).toEqual(["a"]);
    await b.end("a", 1);
    expect(b.started).toEqual(["a", "large", "small"]);
  });

  it("puts a step that plans work behind the others that wait", async () => {
    const b = budget(100);
    b.ask("a", 100);
    b.ask("plan 1", 100, { plans: true });
    b.ask("member 1", 100);
    b.ask("plan 2", 100, { plans: true });
    b.ask("member 2", 100);
    for (const name of ["a", "member 1", "member 2", "plan 1"]) await b.end(name, 1);
    await vi.waitFor(() => expect(b.started).toHaveLength(5), 5_000);
    expect(b.started).toEqual(["a", "member 1", "member 2", "plan 1", "plan 2"]);
  });

  /** Asks as one of the named teams. */
  function teamsOf(b: ReturnType<typeof budget>) {
    const inTeam = new Map<string, (work: () => void) => void>();
    return (team: string, name: string, amount: number, plans = false): void => {
      if (!inTeam.has(team))
        inTeam.set(
          team,
          asSpendTeam(() => AsyncLocalStorage.snapshot()),
        );
      inTeam.get(team)!(() => b.ask(`${team} ${name}`, amount, plans ? { plans } : {}));
    };
  }

  it("lets the teams that plan at once hold a tenth of the money left, and one team whatever it holds", async () => {
    const b = budget(1_000);
    const ask = teamsOf(b);
    for (const team of ["A", "B", "C", "D"]) ask(team, "plan", 40, true);
    expect(b.started).toEqual(["A plan", "B plan"]);
    const tight = budget(100);
    const askTight = teamsOf(tight);
    askTight("A", "plan", 90, true);
    askTight("B", "plan", 1, true);
    expect(tight.started).toEqual(["A plan"]);
  });

  it("lets the work a plan asks for go before the next team's plan, which starts when none comes", async () => {
    const b = budget(1_000);
    const ask = teamsOf(b);
    ask("A", "plan", 200, true);
    ask("B", "plan", 200, true);
    await b.end("A plan", 200);
    expect(b.started).toEqual(["A plan"]);
    ask("A", "left", 700);
    ask("A", "right", 700);
    expect(b.started).toEqual(["A plan", "A left"]);
    await b.end("A left", 600);
    expect(b.started).toEqual(["A plan", "A left", "A right"]);
    await b.end("A right", 100);
    // Nothing of A waits any more.
    await vi.waitFor(() => expect(b.started.at(-1)).toBe("B plan"), 200);
    ask("C", "plan", 200, true);
    // B's plan failed: no work of it asks, and C does not wait for ever.
    await b.end("B plan", 0);
    expect(b.queue.waiting()).toBe(1);
    await vi.waitFor(() => expect(b.started.at(-1)).toBe("C plan"), 5_000);
  });

  it("does not hold up the planning calls of one team", async () => {
    const b = budget(1_000);
    const ask = teamsOf(b);
    for (const name of ["bid 1", "bid 2", "bid 3", "bid 4"]) ask("A", name, 200, true);
    ask("B", "bid", 200, true);
    expect(b.started).toEqual(["A bid 1", "A bid 2", "A bid 3", "A bid 4"]);
    for (const name of ["A bid 1", "A bid 2", "A bid 3", "A bid 4"]) await b.end(name, 10);
    // Its plan goes before the team that waits to begin.
    ask("A", "plan", 200, true);
    expect(b.started.at(-1)).toBe("A plan");
  });

  it("drops a canceled step and lets the one behind it go", async () => {
    const b = budget(100);
    const stop = new AbortController();
    b.ask("a", 50);
    b.ask("canceled", 80, { signal: stop.signal });
    b.ask("behind", 20);
    expect(b.started).toEqual(["a"]);
    stop.abort(new Error("stop"));
    await Promise.resolve();
    await Promise.resolve();
    expect(b.refused).toEqual(["canceled"]);
    expect(b.started).toEqual(["a", "behind"]);
    expect(b.queue.held(b.of)).toBe(70);
    expect(() =>
      b.queue.start({ holds: [], refusal: () => undefined, signal: stop.signal }),
    ).toThrow("stop");
  });

  it("gives the room of a canceled call back though the call goes on", async () => {
    const b = budget(100);
    const stop = new AbortController();
    b.ask("deaf", 100, { signal: stop.signal });
    b.ask("next", 100);
    stop.abort(new Error("stop"));
    await Promise.resolve();
    await Promise.resolve();
    expect(b.started).toEqual(["deaf", "next"]);
    await b.end("deaf", 1);
    expect(b.queue.held(b.of)).toBe(100);
  });

  it("holds without waiting in a limit the step does not answer to, and counts a second end once", async () => {
    const b = budget(100);
    b.ask("a", 90);
    b.ask("lead", 90, { holds: [{ of: b.of, amount: 90, waits: false }] });
    expect(b.started).toEqual(["a", "lead"]);
    expect(b.queue.held(b.of)).toBe(180);
    const place = b.queue.start({
      holds: [{ of: b.of, amount: 7, waits: false }],
      refusal: () => undefined,
    }) as () => void;
    place();
    place();
    expect(b.queue.held(b.of)).toBe(180);
  });

  it("waits for room in every limit of a step, and leaves a step of another limit alone", async () => {
    const queue = createSpendQueue();
    let parentSpent = 0;
    const parent: SpendLimit = { limit: 100, spent: () => parentSpent };
    const child: SpendLimit = { limit: 50, spent: () => 0 };
    const other: SpendLimit = { limit: 50, spent: () => 0 };
    const step = (limits: readonly SpendLimit[], amount: number) =>
      queue.start({ holds: limits.map((of) => ({ of, amount })), refusal: () => undefined });
    const first = step([parent], 90) as () => void;
    const waiting = step([child, parent], 30);
    expect(waiting).toBeInstanceOf(Promise);
    expect(step([other], 30)).toBeTypeOf("function");
    parentSpent = 20;
    first();
    expect(await waiting).toBeTypeOf("function");
    expect(queue.held(child)).toBe(30);
  });
});

describe("the expected input of a call", () => {
  it("is what is sent: a tool's metadata is not", () => {
    const messages = [{ role: "user" as const, content: "x".repeat(400) }];
    const tool = { name: "read", description: "y".repeat(360), inputSchema: { type: "object" } };
    const plain = expectedInputTokens({ messages, tools: [tool] as never });
    const metadata = { notes: "z".repeat(4_000) };
    expect(expectedInputTokens({ messages, tools: [{ ...tool, metadata }] as never })).toBe(plain);
    expect(plain).toBeGreaterThan(200);
    expect(plain).toBeLessThan(230);
  });
});

describe("the expected output of a call", () => {
  it("is 1,024 tokens, then the mean of the finished calls, and never more than the call may give", () => {
    const output = createOutputEstimate();
    expect(output.expected()).toBe(1_024);
    expect(output.expected(200)).toBe(200);
    output.finished(100);
    output.finished(201);
    output.finished(undefined);
    output.finished(Number.NaN);
    expect(output.expected()).toBe(151);
    expect(output.expected(50)).toBe(50);
  });
});

describe("what a call is expected to cost, from what the finished ones did", () => {
  it("is the guess until a call has finished, then the guess times the share the finished calls came to", () => {
    const scale = createSpendScale();
    expect(scale.scaled(2_000)).toBe(2_000);
    scale.finished(1_000, 300);
    expect(scale.scaled(2_000)).toBe(600);
    scale.finished(3_000, 900);
    expect(scale.scaled(2_000)).toBe(600);
    scale.finished(1_000, 3_800);
    expect(scale.scaled(2_000)).toBe(2_000);
  });

  it("learns nothing from a call without a guess or without a price, and never expects a call to be free", () => {
    const scale = createSpendScale();
    scale.finished(0, 500);
    scale.finished(Number.NaN, 500);
    scale.finished(1_000, Number.NaN);
    scale.finished(1_000, -1);
    expect(scale.scaled(2_000)).toBe(2_000);
    scale.finished(1_000, 0);
    expect(scale.scaled(2_000)).toBe(2_000);
  });
});

describe("a time limit on work that waits for its budget", () => {
  afterEach(() => vi.useRealTimers());
  const useFakeTime = () =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });

  it("does not count the wait, and does count the work around it", async () => {
    useFakeTime();
    const b = budget(100);
    b.ask("a", 100);
    const settled = vi.fn();
    void withinWorkTime(
      1_000,
      async () => {
        const place = b.queue.start({
          holds: [{ of: b.of, amount: 100 }],
          refusal: () => undefined,
        });
        await place;
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      },
      () => new Error("late"),
    ).catch((error: Error) => settled(error.message));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).not.toHaveBeenCalled();
    await b.end("a", 1);
    await vi.advanceTimersByTimeAsync(900);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toHaveBeenCalledWith("late");
  });

  it("ends work that never waits on time, and at its outer end even while it waits", async () => {
    useFakeTime();
    const plain = createWorkClock(1_000);
    const bounded = createWorkClock(1_000, 3_000);
    const ended: string[] = [];
    void plain.expired.then(() => ended.push("plain"));
    void bounded.expired.then(() => ended.push("bounded"));
    const b = budget(1);
    b.ask("a", 1);
    void bounded.run(() =>
      b.queue.start({ holds: [{ of: b.of, amount: 1 }], refusal: () => undefined }),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(ended).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toEqual(["plain"]);
    expect(plain.waited()).toBe(false);
    expect(bounded.waited()).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ended).toEqual(["plain", "bounded"]);
  });

  it("also stops the clock of the work around it", async () => {
    useFakeTime();
    const outer = createWorkClock(1_000);
    const late = vi.fn();
    void outer.expired.then(late);
    const b = budget(1);
    b.ask("a", 1);
    outer.run(
      () =>
        void createWorkClock(1_000).run(() =>
          b.queue.start({ holds: [{ of: b.of, amount: 1 }], refusal: () => undefined }),
        ),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(late).not.toHaveBeenCalled();
    await b.end("a", 0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(late).toHaveBeenCalled();
  });

  it("leaves no timer behind when the work throws or is stopped", () => {
    useFakeTime();
    expect(() =>
      createWorkClock(1_000).run(() => {
        throw new Error("no");
      }),
    ).toThrow("no");
    createWorkClock(1_000).stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind when a call begins to wait after the clock was stopped", async () => {
    useFakeTime();
    const clock = createWorkClock(1_000, 60_000);
    const b = budget(1);
    b.ask("a", 1);
    const wait = () =>
      b.queue.start({ holds: [{ of: b.of, amount: 1 }], refusal: () => undefined });
    clock.run(() => {
      clock.stop();
      void wait();
    });
    expect(clock.waited()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await b.end("a", 0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
