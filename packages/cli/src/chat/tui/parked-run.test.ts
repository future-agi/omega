/** When the provider is away for long: how long a run waits, what for, and what it goes on with. */
import { describe, expect, it } from "vitest";
import type { Message, RunInput, RunOutput } from "@omega/core";
import { mayParkAt, sleepOrStop, TurnPlace } from "../durable-turn.js";
import { isProviderOutage, PARK_LONGEST_WAIT_MS, parkDelayMs } from "../retry-policy.js";
import {
  type ParkedWait,
  parkedLine,
  runParkedThroughOutage,
  runTurnWithRetry,
  TurnRetryWindowExpiredError,
} from "./turn-retry.js";

const away = (status = 503) =>
  Object.assign(new Error(`${status} Service Unavailable`), { status });
const network = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });

/** A clock that only waiting moves. */
function clock() {
  const waits: number[] = [];
  let at = 0;
  return {
    waits,
    now: () => at,
    pass: (ms: number) => {
      at += ms;
    },
    sleep: async (ms: number) => {
      waits.push(ms);
      at += ms;
    },
  };
}

describe("an outage", () => {
  it("is a server that fails, is overloaded or cannot be reached, also when the answer had begun", () => {
    for (const error of [
      away(),
      away(500),
      away(529),
      away(429),
      network(),
      Object.assign(network(), { phase: "stream", replaySafe: false }),
    ])
      expect(isProviderOutage(error), String(error)).toBe(true);
  });

  it("is none after a stop, for a refused key, a spent account, a model that is not there, or a wrong request", () => {
    const stopped = new DOMException("stopped", "AbortError");
    for (const error of [
      stopped,
      Object.assign(new Error("401 invalid api key"), { status: 401 }),
      Object.assign(new Error("400 bad request"), { status: 400 }),
      Object.assign(
        new Error(
          "429 You exceeded your current quota, please check your plan and billing details. insufficient_quota",
        ),
        { status: 429 },
      ),
      Object.assign(new Error("404 model not found"), { status: 404 }),
      new TurnRetryWindowExpiredError(1, away()),
      new Error("a bug"),
    ])
      expect(isProviderOutage(error), String(error)).toBe(false);
  });
});

describe("a parked run", () => {
  it("asks again after longer and longer waits, up to five minutes, and goes on when the provider is back", async () => {
    const { sleep, now, waits } = clock();
    const parked: ParkedWait[] = [];
    let probes = 0;
    const result = await runParkedThroughOutage({
      windowMs: 3_600_000,
      signal: new AbortController().signal,
      mayPark: isProviderOutage,
      sleep,
      now,
      onPark: (wait) => parked.push(wait),
      attempt: async (probe) => {
        probes = probe;
        if (probe < 12) throw away();
        return "went on";
      },
    });
    expect([result, probes]).toEqual(["went on", 12]);
    expect(waits.map((ms) => ms / 1_000)).toEqual([
      0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300,
    ]);
    expect(Math.max(...waits)).toBe(PARK_LONGEST_WAIT_MS);
    expect(parkDelayMs(10_000)).toBe(PARK_LONGEST_WAIT_MS);
    expect(parkedLine(parked[4]!)).toMatch(
      /parked at its last finished step and goes on by itself: next try in 8s, 60m left$/u,
    );
  });

  it("asks a last time when the time is up, and then says how long it waited", async () => {
    const { sleep, now, waits } = clock();
    let asked = 0;
    const run = runParkedThroughOutage({
      windowMs: 2_000,
      signal: new AbortController().signal,
      mayPark: isProviderOutage,
      sleep,
      now,
      attempt: async () => {
        asked += 1;
        throw away();
      },
    });
    await expect(run).rejects.toMatchObject({
      name: "TurnRetryWindowExpiredError",
      elapsedMs: 2_000,
    });
    expect([waits, asked]).toEqual([[500, 1_000, 500], 4]);
  });

  it("begins the time anew when a step was finished in between", async () => {
    const { sleep, now, waits } = clock();
    const moved = [false, false, true, false];
    const run = runParkedThroughOutage({
      windowMs: 20_000,
      signal: new AbortController().signal,
      mayPark: isProviderOutage,
      hasMoved: () => moved.shift() ?? false,
      sleep,
      now,
      attempt: async (probe) => {
        if (moved.length === 0) return probe;
        throw away();
      },
    });
    expect(await run).toBe(2);
    expect(waits).toEqual([500, 1_000, 500, 1_000]);
  });

  it("does not wait without the option, for another failure, or after a stop", async () => {
    const { sleep, now, waits } = clock();
    const stop = new AbortController();
    const run = (over: { windowMs?: number; error?: unknown; signal?: AbortSignal }) =>
      runParkedThroughOutage({
        windowMs: over.windowMs ?? 60_000,
        signal: over.signal ?? stop.signal,
        mayPark: isProviderOutage,
        sleep,
        now,
        attempt: async () => {
          throw over.error ?? away();
        },
      });
    await expect(run({ windowMs: 0 })).rejects.toThrow("503");
    await expect(run({ error: new Error("a bug") })).rejects.toThrow("a bug");
    stop.abort();
    await expect(run({})).rejects.toThrow("503");
    expect(waits).toEqual([]);
  });

  it("ends its wait at once when the person stops", async () => {
    const stop = new AbortController();
    const waiting = sleepOrStop(() => new Promise(() => undefined), 60_000, stop.signal);
    stop.abort();
    await waiting;
  });

  it("does not ask every eight seconds either while nothing has come yet", async () => {
    const { sleep, now, waits } = clock();
    let asked = 0;
    await runTurnWithRetry({
      maxRetries: 1,
      retryWindowMs: 600_000,
      signal: new AbortController().signal,
      sleep,
      now,
      run: async () => {
        if ((asked += 1) < 8) throw away();
      },
    });
    expect(asked).toBe(8);
    expect(waits.slice(1)).toEqual([500, 1_000, 2_000, 4_000, 8_000, 16_000]);
  });
});

describe("the place of a turn", () => {
  const none = { open: () => [], isKept: () => true };
  const input = { input: "publish it", sessionId: "s" } as RunInput;
  const transcript = [
    { role: "system", content: "rules" },
    { role: "user", content: "publish it" },
    { role: "tool", content: "done" },
  ] as Message[];

  it("lets a run be parked once every tool has ended and stands in the transcript", () => {
    const place = new TurnPlace();
    expect(place.isTraced()).toBe(false);
    place.toolBegan();
    expect(place.mayPark(away(), none)).toBe(false); // it still runs
    place.toolEnded();
    expect(place.mayPark(away(), none)).toBe(false); // a run that began at the front would do it twice
    place.stepDone(transcript);
    expect(place.mayPark(away(), none)).toBe(true);
    expect(place.mayPark(new Error("a bug"), none)).toBe(false);
  });

  it("does not let it when nobody knows the outcome of a call, or when calls cannot be written down", () => {
    const at = { error: away(), toolsStarted: 1, toolsSettled: 1, hasText: false };
    expect(mayParkAt({ ...at, claims: none })).toBe(true);
    expect(mayParkAt({ ...at, claims: { ...none, open: () => [{} as never] } })).toBe(false);
    expect(mayParkAt({ ...at, claims: { ...none, isKept: () => false } })).toBe(false);
  });

  it("goes on behind the last finished step, with its tools' results, and does not repeat what was read", () => {
    const place = new TurnPlace();
    place.heard("I look first. ");
    place.toolBegan();
    place.toolEnded();
    place.stepDone(transcript);
    place.heard("It is publ");
    const goesOn = place.goOn(input, true);
    expect(goesOn.history).toEqual(transcript.slice(1));
    expect(goesOn.input).toContain("Do not run a finished command");
    expect(goesOn.input).toContain("It is publ");
    expect(goesOn.input).not.toContain("I look first");
    expect(place.whole({ content: "ished." } as RunOutput).content).toBe("It is published.");
  });

  it("remembers what was read at every probe, until the next step is finished", () => {
    const place = new TurnPlace();
    place.heard("Half an ans");
    place.goOn(input, true);
    expect(place.goOn(input, true).input).toContain("Half an ans"); // the provider did not answer the first time
    place.heard("wer, and");
    place.takenBack(); // the runtime sends this one again
    const again = place.goOn(input, true).input;
    expect(again).toContain("Half an ans");
    expect(again).not.toContain("wer, and");
    place.stepDone(transcript);
    expect(place.goOn(input, true).input).not.toContain("Half an ans");
    expect(place.whole({ content: "Done." } as RunOutput).content).toBe("Done.");
  });

  it("asks for the whole answer when nobody has read the first part of it", () => {
    const place = new TurnPlace();
    place.heard("Half an ans");
    expect(place.goOn(input, false)).toBe(input);
    expect(place.whole({ content: "All of it." } as RunOutput).content).toBe("All of it.");
  });

  it("is the message itself before the first finished step", () => {
    const place = new TurnPlace();
    expect(place.goOn(input, true)).toBe(input);
    place.heard("Half an ans");
    expect(place.goOn(input, true).input).toMatch(/^publish it\n\n\(.*Half an ans\)$/su);
    const parts = place.goOn(
      { ...input, input: [{ type: "text", text: "publish it" }] } as RunInput,
      true,
    ).input;
    expect(parts).toHaveLength(2);
  });
});
