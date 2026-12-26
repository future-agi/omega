import { RuntimeContextManager } from "@omega/core";
import { describe, expect, it } from "vitest";
import { keepLongMessagesGoing } from "./long-message-monitor.js";
import { createNoProgressWatch, noProgressStop } from "./no-progress.js";

type Review = Parameters<RuntimeContextManager["reviewTurn"]>[0];

/** The thresholds of the chat (`HARNESS_MONITOR_THRESHOLDS`). */
const thresholds = {
  compactAtTokenFraction: 0.7,
  consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 4,
  stallTurns: 6,
  maxFreshStarts: 3,
};
const same = (turn: number, over: Partial<Review> = {}): Review => ({
  turn,
  anchor: { systemPrompt: "You help.", goal: "watch the build", constraints: [] },
  messages: [
    { role: "user", content: "watch the build" },
    { role: "assistant", content: "still building" },
  ],
  estTokens: 100,
  rotSignals: [],
  repeatedToolKey: "shell tail build.log",
  repeatCount: 4,
  turnsSinceCoreProgress: 6,
  sandboxId: "run-1",
  ...over,
});
async function actions(
  manager: RuntimeContextManager,
  reviews: readonly Review[],
): Promise<string[]> {
  const found: string[] = [];
  for (const review of reviews) found.push((await manager.reviewTurn(review)).decision.action);
  return found;
}
/** The step hooks of the runs here, which hold their watches as long as they run. */
const held: object[] = [];
/** One step of this run goes into a watch of its own; with `waits`, a step that waited on purpose. */
function watched(runId: string, waits = false): void {
  const watch = createNoProgressWatch();
  held.push(watch);
  const call = { name: "shell", arguments: { command: waits ? "sleep 30" : "tail build.log" } };
  for (const id of ["1", "2"])
    noProgressStop(watch, call, { id, ok: true, content: id }, waits ? 30_000 : 0, runId);
}
const reviews = Array.from({ length: 5 }, (_, turn) => same(turn + 1));

describe("core's monitor in a message of many steps", () => {
  it("ends the run after three fresh starts without the wrapper", async () => {
    const manager = new RuntimeContextManager({ thresholds, windowMax: 200_000 });
    expect(await actions(manager, reviews)).toEqual([
      "freshStart",
      "freshStart",
      "freshStart",
      "escalate",
      "escalate",
    ]);
  });

  it("gives its fresh starts, and never ends the run", async () => {
    const manager = new RuntimeContextManager({ thresholds, windowMax: 200_000 });
    keepLongMessagesGoing(manager);
    watched("run-1");
    expect(await actions(manager, reviews)).toEqual([
      "freshStart",
      "freshStart",
      "freshStart",
      "continue",
      "continue",
    ]);
  });

  it("still ends a run without a watch, also beside a message that has one", async () => {
    const manager = new RuntimeContextManager({ thresholds, windowMax: 200_000 });
    keepLongMessagesGoing(manager);
    watched("message", true);
    const both = reviews.flatMap((review) => [
      { ...review, sandboxId: "message" },
      { ...review, sandboxId: "delegate" },
    ]);
    const done = await actions(manager, both);
    expect(done.filter((_, at) => at % 2 === 0)).toEqual(Array(5).fill("continue"));
    expect(done.filter((_, at) => at % 2 === 1)).toEqual([
      "freshStart",
      "freshStart",
      "freshStart",
      "escalate",
      "escalate",
    ]);
  });

  it("gives each run its own fresh starts: a command beside a message does not use up those of the message", async () => {
    const manager = new RuntimeContextManager({ thresholds, windowMax: 200_000 });
    keepLongMessagesGoing(manager);
    watched("message");
    await actions(
      manager,
      reviews.map((review) => ({ ...review, sandboxId: "btw" })),
    );
    expect(
      await actions(
        manager,
        reviews.map((review) => ({ ...review, sandboxId: "message" })),
      ),
    ).toEqual(["freshStart", "freshStart", "freshStart", "continue", "continue"]);
  });

  it("knows the watch of every run, however many run at the same time", async () => {
    const manager = new RuntimeContextManager({ thresholds, windowMax: 200_000 });
    keepLongMessagesGoing(manager);
    const runs = Array.from({ length: 1_200 }, (_, at) => `helper-${at}`);
    // All of them take a step before the first one is reviewed.
    for (const run of runs) watched(run, true);
    for (const run of runs)
      expect(await actions(manager, [same(1, { sandboxId: run })])).toEqual(["continue"]);
  });

  it("lets a message that waits keep its messages, and still makes room when they are too many", async () => {
    const manager = new RuntimeContextManager({ thresholds, windowMax: 200_000 });
    keepLongMessagesGoing(manager);
    watched("run-1", true);
    expect(await actions(manager, reviews)).toEqual(Array(5).fill("continue"));
    expect(manager.freshStartsUsed).toBe(0);
    expect(await actions(manager, [same(6, { estTokens: 150_000 })])).toEqual(["compact"]);
  });
});
