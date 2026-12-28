// The turns of a chat, by where each message stands: a message edited or answered again is a branch of its turn, and the story is the way that a
// conversation really went. The chat of every test here: Mrs Green (a), edited to Mr Brown (b); a question after Mrs Green (c), asked again (c2);
// a question after Mr Brown (d).
import { describe, expect, it } from "vitest";
import { crumbRun, crumbTurn } from "../app/turn-crumb.js";
import { countWords, railTurnRows, threadCounts } from "../threads/rail-turns.js";
import { titleRunOf } from "../threads/title-run.js";
import {
  listedTurns,
  newestRunOf,
  storyPlan,
  turnsOf,
  versionName,
  type ConversationRun,
} from "./turn-model.js";

const said = (
  id: string,
  at: number,
  turn: string,
  after: string | null,
  more: Partial<ConversationRun> = {},
): ConversationRun => ({ id, createdMs: at, chat: { turn, after }, ...more });
const green = said("a", 10, "green", null),
  brown = said("b", 20, "brown", null),
  which = said("c", 30, "which", "a"),
  again = said("c2", 40, "which", "a"),
  other = said("d", 50, "other", "b");
const all = [green, brown, which, again, other];
const pick = (runs: readonly ConversationRun[], id?: string) => {
  const turns = turnsOf(runs),
    turn = turns.find((each) => each.versions.some((version) => version.runId === id));
  const { shown, branch } = storyPlan(
    turns,
    new Map(turn === undefined ? [] : [[turn.number, id!]]),
  );
  return {
    shown: shown.map(({ version }) => version.runId),
    branch:
      branch === undefined
        ? undefined
        : [branch.turnNumber, branch.continued.number, branch.inChat],
  };
};

describe("the turns of a chat", () => {
  it("are the messages that follow one reply, each edit and each new answer a branch", () => {
    const turns = turnsOf(all);
    expect(
      turns.map((turn) => [
        turn.number,
        turn.after,
        turn.versions.map((version) => [version.runId, versionName(version), version.parentNumber]),
      ]),
    ).toEqual([
      [
        1,
        null,
        [
          ["a", "Original", undefined],
          ["b", "Edited message", 1],
        ],
      ],
      [
        2,
        "a",
        [
          ["c", "Original", undefined],
          ["c2", "Retry", 1],
        ],
      ],
      [3, "b", [["d", "Original", undefined]]],
    ]);
  });

  it("keep a fork of a message in its turn, and count a retry of an edited message from that one", () => {
    const [turn] = turnsOf([
      green,
      brown,
      said("f", 25, "green", null, {
        parentRunId: "a",
        relation: "fork",
        editedNodeIds: ["input"],
      }),
      said("b2", 28, "brown", null),
    ]);
    expect(
      turn!.versions.map((version) => [version.runId, version.relation, version.parentNumber]),
    ).toEqual([
      ["a", "as-written", undefined],
      ["b", "edit", 1],
      ["f", "fork", 1],
      ["b2", "retry", 2],
    ]);
  });
});

describe("the story of a chat", () => {
  it("is the way to the run shown, and never another customer above an answer", () => {
    expect(pick(all, "c2")).toEqual({ shown: ["a", "c2"], branch: undefined });
    expect(pick(all, "c")).toEqual({ shown: ["a", "c"], branch: undefined });
    expect(pick(all, "d")).toEqual({ shown: ["b", "d"], branch: undefined });
  });

  it("goes on from the run shown as far as a message followed it, with the newest answer", () => {
    expect(pick(all, "a")).toEqual({ shown: ["a", "c2"], branch: undefined });
    expect(pick(all, "b")).toEqual({ shown: ["b", "d"], branch: undefined });
  });

  it("without a run in the address is the way to the newest one, however old the turn is", () => {
    expect(pick(all)).toEqual({ shown: ["b", "d"], branch: undefined });
    const late = { ...brown, createdMs: 35 };
    expect(pick([green, which, late])).toEqual({ shown: ["b"], branch: [2, 1, true] });
    expect(newestRunOf(turnsOf([green, which, late]))).toBe("b");
  });

  it("says that the next turn is on another branch, and a message can be sent here all the same", () => {
    expect(pick([green, brown, which], "b")).toEqual({ shown: ["b"], branch: [2, 1, true] });
  });

  it("starts at a reply that is gone, and ends on a run that says it follows itself", () => {
    expect(pick([said("x", 10, "x", "deleted"), said("y", 20, "y", "x")], "y")).toEqual({
      shown: ["x", "y"],
      branch: undefined,
    });
    expect(pick([said("x", 10, "x", "y"), said("y", 20, "y", "x")], "y").shown).toEqual(["x", "y"]);
    expect(pick([said("x", 10, "x", "x")], "x").shown).toEqual(["x"]);
  });

  it("puts a run started in Graph after the newest run made before it, as Chat does", () => {
    const graph: ConversationRun = { id: "g", createdMs: 45 };
    expect(pick([green, brown, which, again, graph], "g")).toEqual({
      shown: ["a", "c2", "g"],
      branch: undefined,
    });
    expect(pick([green, which, { ...brown, createdMs: 35 }, graph], "g")).toEqual({
      shown: ["b", "g"],
      branch: undefined,
    });
  });

  it("stays read from time where no message says where it stands", () => {
    const runs: ConversationRun[] = [
      { id: "a", createdMs: 10 },
      { id: "b", createdMs: 20 },
      { id: "a2", createdMs: 30, parentRunId: "a", relation: "fork" },
    ];
    expect(pick(runs, "a2")).toEqual({ shown: ["a2"], branch: [2, 1, undefined] });
    expect(pick(runs)).toEqual({ shown: ["a", "b"], branch: undefined });
    expect(newestRunOf(turnsOf(runs))).toBe("b");
  });
});

describe("the lists beside it", () => {
  const listed = all.map(({ id, chat }) => ({ id, chat }));
  it("count and name the same turns and branches", () => {
    expect(countWords(threadCounts(listed))).toBe("3 turns · 4 branches");
    expect(railTurnRows(listed).map((row) => [row.id, row.depth, row.rowName])).toEqual([
      ["a", 0, "Turn 1 · Branch 1 · Original"],
      ["b", 1, "Turn 1 · Branch 2 · Edited message"],
      ["c", 0, "Turn 2 · Branch 1 · Original"],
      ["c2", 1, "Turn 2 · Branch 2 · Retry"],
      ["d", 0, "Turn 3"],
    ]);
    expect(railTurnRows(listed)[1]!.title).toBe("Turn 1 · Branch 2 of 2 · Edited message");
  });

  it("title the chat and its head by the branch that is shown", () => {
    expect(["a", "b", "c2", "d", undefined].map((id) => titleRunOf(listed, id))).toEqual([
      "a",
      "b",
      "a",
      "b",
      "b",
    ]);
    const turns = listedTurns(listed.slice(0, 2).concat(listed[2]!));
    expect([
      crumbTurn(turns, "b")?.number,
      crumbRun(turns, "b"),
      crumbTurn(turns, undefined)?.number,
    ]).toEqual([1, "b", 2]);
    const answeredAgain = listedTurns([listed[0]!, listed[2]!, listed[1]!]);
    expect([
      crumbTurn(answeredAgain, undefined)?.number,
      crumbRun(answeredAgain, undefined),
    ]).toEqual([1, "b"]);
  });
});
