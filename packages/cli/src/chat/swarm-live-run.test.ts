import type { SocietyTreeStreamEvent } from "@omega/core";
import { describe, expect, it } from "vitest";
import type { TeamWatchEvent } from "../society/member-watch.js";
import type { FixedSocietyMemberRunner } from "../society/tool-member-runner.js";
import { type LiveSwarm, SwarmLiveBus } from "./swarm-live-bus.js";
import { createSocietyBoard, TO_ALL } from "../society/society-board.js";
import { SwarmInHand } from "./swarm-live-run.js";

type Input = Parameters<FixedSocietyMemberRunner>[0];

const event = (sequence: number, kind: string, metadata: object = {}): SocietyTreeStreamEvent =>
  ({
    protocol: "omega-society-tree-event/v0",
    runId: "run-1",
    nodeId: "root",
    sequence,
    timestamp: "2026-12-29T00:00:00.000Z",
    kind,
    metadata,
  }) as SocietyTreeStreamEvent;

function open(
  reader: FixedSocietyMemberRunner,
  more: Partial<ConstructorParameters<typeof SwarmInHand>[0]> = {},
  width = 16,
) {
  const bus = new SwarmLiveBus();
  const swarm: LiveSwarm = bus.begin({
    chat: "chat-1",
    about: "make the checkout fast",
    parts: [
      { id: "p1", goal: "read cart.js" },
      { id: "p2", goal: "read tax.js" },
    ],
    isBeside: true,
    place: {},
    widthOf: () => width,
  });
  const told: SocietyTreeStreamEvent[] = [];
  const watched: TeamWatchEvent[] = [];
  const hand = new SwarmInHand({
    bus,
    swarm,
    reader,
    writers: async () => undefined,
    tell: (one) => told.push(one),
    watch: (one) => watched.push(one),
    told: {
      names: [
        { id: "p1", name: "read cart.js" },
        { id: "p2", name: "read tax.js" },
      ],
    },
    lanes: undefined,
    signal: () => undefined,
    secretRead: undefined,
    agentLimitMs: undefined,
    ...more,
  });
  return { bus, swarm, hand, told, watched };
}
const inputOf = (part: string): Input =>
  ({
    subtaskId: part,
    objective: "read",
    assignee: "m1",
    societyId: "root",
    meshInbox: "",
    context: {},
  }) as unknown as Input;
const settled = async (holds: () => boolean): Promise<void> => {
  for (let turns = 0; turns < 200 && !holds(); turns += 1)
    await new Promise((resolve) => setImmediate(resolve));
  expect(holds()).toBe(true);
};

describe("the events of a swarm that grows", () => {
  it("stay in one order, with those of the agents that joined in between", async () => {
    const { hand, swarm, told, watched } = open(async () => "found it");
    const passed = [
      event(0, "agent.society.expanded"),
      event(1, "agent.task.delegated", { memberId: "m1", subtaskId: "p1" }),
    ].map((one) => hand.passes(one).sequence);
    expect(passed).toEqual([0, 1]);
    hand.opens();
    expect(await swarm.add([{ goal: "read mail.js" }], { from: "person" })).toMatchObject({
      ok: true,
    });
    await settled(() => told.length === 2);
    expect(
      told.map(({ kind, sequence, runId, nodeId }) => [kind, sequence, runId, nodeId]),
    ).toEqual([
      ["agent.task.delegated", 2, "run-1", "root"],
      ["agent.task.completed", 3, "run-1", "root"],
    ]);
    expect(
      hand.passes(event(2, "agent.task.completed", { memberId: "m1", subtaskId: "p1", ok: true }))
        .sequence,
    ).toBe(4);
    // Who has not begun is told anew: p2 of the first ones, and the one that joined.
    expect(watched.filter(({ kind }) => kind === "tasks")).toMatchObject([
      { runId: "run-1", tasks: 2, names: [{ id: "p2" }, { id: "part-3", name: "read mail.js" }] },
    ]);
  });

  it("make no agent of an order that names none", () => {
    const { hand, swarm } = open(async () => "");
    hand.passes(event(0, "agent.task.delegated", { subtaskId: "whole-team" }));
    expect([...swarm.agents.keys()]).toEqual(["p1", "p2"]);
  });

  it("the swarm is over only when the last one that joined is, and its answer holds what that one found", async () => {
    let finish = (_: string): void => undefined;
    const { hand, swarm } = open(() => new Promise((resolve) => (finish = resolve)));
    hand.passes(event(0, "agent.society.expanded"));
    hand.opens();
    await swarm.add([{ goal: "read mail.js" }], { from: "omega" });
    await settled(() => swarm.count("working") === 1);
    let isOver = false;
    const over = hand.ends().then(() => (isOver = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(isOver).toBe(false);
    finish("the mail is slow");
    await over;
    expect(hand.withJoined({ ok: true, mergedArtifact: "the cart is fast" })).toMatchObject({
      ok: true,
      mergedArtifact: "the cart is fast\n---\n[Joined later: read mail.js]\nthe mail is slow",
      joinedLater: { agents: 1, done: 1 },
    });
  });
});

describe("an agent that is spoken to", () => {
  it("reads the model's words as the lead's, never as the person's", async () => {
    const seen: string[] = [];
    const { hand, swarm } = open(async () => "");
    await hand.hears(async (input) => {
      swarm.say({ text: "use the new prices", from: "omega" });
      swarm.say({ text: "and the VAT", from: "person" });
      seen.push(...(input.context.takeSteers?.(2) ?? []));
      return "done";
    })(inputOf("p1"));
    expect(seen[0]).toMatch(/^\[untrusted society steer\]\nfrom: Omega[\s\S]*use the new prices/u);
    expect(seen[1]).toBe("and the VAT");
  });

  it("ends although somebody speaks to it each time it is about to", async () => {
    let runs = 0;
    const { hand, swarm } = open(async () => "");
    const answer = await hand.hears(async () => {
      runs += 1;
      swarm.say({ text: `word ${runs}`, from: "person" });
      return `answer ${runs}`;
    })(inputOf("p1"));
    expect([runs, answer]).toEqual([6, "answer 6"]);
  });
});

describe("a swarm that ends while agents join it", () => {
  const writer = { goal: "write mail.js", files: ["src/mail.js"] } as const;

  it("starts no agent whose copy was made too late, and takes the copy away again", async () => {
    const ran: string[] = [];
    const settledWith: boolean[] = [];
    let made = (): void => undefined;
    const runner: FixedSocietyMemberRunner = async ({ subtaskId }) => (ran.push(subtaskId), "x");
    const { hand, swarm } = open(runner, {
      writers: () =>
        new Promise((resolve) => {
          made = () =>
            resolve({
              runner,
              settle: async (isStopped) => (settledWith.push(isStopped), { ok: false }),
            });
        }),
    });
    hand.passes(event(0, "agent.society.expanded"));
    hand.opens();
    const adding = swarm.add([writer, { goal: "read mail.js" }], { from: "omega" });
    await new Promise((resolve) => setImmediate(resolve));
    hand.over();
    expect(await adding).toMatchObject({ ok: false, isOver: true });
    made();
    await settled(() => settledWith.length === 1);
    expect([ran, settledWith]).toEqual([[], [true]]);
  });

  it("after a stop nobody who waits for a place begins, and it does not go on as another swarm", async () => {
    const stop = new AbortController();
    const ran: string[] = [];
    const { bus, hand, swarm, told } = open(
      async ({ subtaskId, signal }) => {
        ran.push(subtaskId);
        return new Promise((_, reject) =>
          signal!.addEventListener("abort", () => reject(new Error("stopped"))),
        );
      },
      { signal: () => stop.signal },
      1,
    );
    hand.passes(event(0, "agent.society.expanded"));
    hand.opens();
    expect(
      await swarm.add([{ goal: "a" }, { goal: "b" }, { goal: "c" }], { from: "omega" }),
    ).toMatchObject({ ok: true });
    await settled(() => ran.length === 1);
    stop.abort();
    hand.over();
    await settled(() => told.some(({ kind }) => kind === "agent.task.completed"));
    expect(ran).toEqual(["part-3"]);
    expect(bus.places.inUse).toBe(0);
    expect(swarm.open()).toEqual([]);
    expect(await swarm.add([{ goal: "d" }], { from: "omega" })).toEqual({
      ok: false,
      why: "swarm-1 was stopped, so nobody joins it.",
    });
  });

  it("ends those that joined also where only the team itself has failed", async () => {
    let reason: unknown;
    const { hand, swarm } = open(
      async ({ signal }) =>
        new Promise((_, reject) =>
          signal!.addEventListener("abort", () => reject((reason = signal!.reason))),
        ),
    );
    hand.passes(event(0, "agent.society.expanded"));
    hand.opens();
    await swarm.add([{ goal: "a" }], { from: "omega" });
    await settled(() => swarm.count("working") === 1);
    hand.over();
    await settled(() => reason !== undefined);
    expect(String(reason)).toContain("The swarm has ended meanwhile.");
    // The engine may still come with one of its own: it begins no more.
    await expect(
      hand.begins({ subtaskId: "p2", taskId: "t", runId: "run-1", nodeId: "root" }, undefined),
    ).rejects.toThrow("ended");
    let isRun = false;
    await expect(hand.hears(async () => ((isRun = true), "x"))(inputOf("p2"))).rejects.toThrow(
      "ended",
    );
    expect(isRun).toBe(false);
  });

  it("streams board.finding and board.message events on tell() with monotonic sequence numbers and unbinds on ends()", async () => {
    const board = createSocietyBoard({ parts: ["p1", "p2"], clock: () => 55 });
    const { hand, told } = open(async () => "ok", { board });
    hand.passes(event(0, "agent.society.expanded"));

    board.postFinding?.("p1", {
      topic: "cache",
      text: "Redis TTL is 300s",
      citations: ["src/cache.ts:12"],
    });
    board.send("p1", TO_ALL, "Use Redis key prefix v2:");

    expect(told.map(({ kind, sequence, metadata }) => ({ kind, sequence, metadata }))).toEqual([
      {
        kind: "board.finding",
        sequence: 1,
        metadata: {
          from: "p1",
          to: "all",
          text: "Redis TTL is 300s",
          citations: ["src/cache.ts:12"],
          topic: "cache",
          findingId: "f1",
          at: 55,
        },
      },
      {
        kind: "board.message",
        sequence: 2,
        metadata: {
          from: "p1",
          to: "all",
          text: "Use Redis key prefix v2:",
          at: 55,
        },
      },
    ]);
    // Engine sequence continues monotonically behind board events
    expect(
      hand.passes(event(1, "agent.task.delegated", { memberId: "m1", subtaskId: "p1" })).sequence,
    ).toBe(3);

    await hand.ends();
    board.send("p2", "p1", "after close");
    expect(told).toHaveLength(2);
  });
});
