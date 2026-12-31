// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  SOCIETY_BOARD_EVENT_PROTOCOL,
  SocietyBoardModel,
  STUDIO_SOCIETY_PROTOCOL,
  foldStudioSociety,
  type SocietyBoardEvent,
  type StudioSocietyFrame,
} from "@omega/studio-protocol/client";
import { SocietyMemberTable } from "./SocietyMemberTable.js";
import { SocietyScreenModel, societyMemberDetail } from "./society-model.js";
import { countedSpendWords } from "./society-words.js";

const base = { protocol: STUDIO_SOCIETY_PROTOCOL, society: "swarm" } as const;
let frame = 0;
let sequence = -1;

function event(
  kind: string,
  nodeId: string,
  metadata: Record<string, unknown>,
): StudioSocietyFrame {
  sequence += 1;
  return {
    ...base,
    type: "event",
    frame: ++frame,
    after: sequence - 1,
    runId: "run",
    sequence,
    timestamp: new Date(1_000 + sequence).toISOString(),
    kind,
    nodeId,
    metadata: metadata as never,
  };
}

function boardEvent(sequence: number, memberId: string): SocietyBoardEvent {
  return {
    protocol: SOCIETY_BOARD_EVENT_PROTOCOL,
    runId: "run",
    sequence,
    timestamp: new Date(1_000 + sequence).toISOString(),
    kind: "agent.task.progress",
    nodeId: "root",
    metadata: { memberId, text: `line-${sequence}` },
  };
}

describe("SocietyScreenModel", () => {
  it("keeps every scrubber position equal to the canonical full fold", () => {
    frame = 0;
    sequence = -1;
    const frames: StudioSocietyFrame[] = [
      {
        ...base,
        type: "start",
        frame: ++frame,
        after: -1,
        goal: "Ship",
        rootNodeId: "root",
        candidates: [{ id: "ada", name: "Ada" }],
      },
      event("agent.task.delegated", "root", { memberId: "ada", objective: "Build" }),
      event("agent.task.progress", "root", { memberId: "ada", text: "working" }),
      {
        ...base,
        type: "formed",
        frame: ++frame,
        after: sequence,
        nodeId: "root",
        members: [{ memberId: "ada", role: "builder" }],
      },
      event("agent.task.completed", "root", { memberId: "ada", ok: true, summary: "done" }),
      {
        ...base,
        type: "end",
        frame: ++frame,
        after: sequence,
        succeeded: true,
        reason: null,
        events: sequence + 1,
      },
    ];
    const model = new SocietyScreenModel({ clock: () => 10_000 });
    model.setItems(frames);

    for (let position = 0; position <= frames.length; position += 1) {
      expect(model.at(position).fold).toEqual(foldStudioSociety(frames.slice(0, position)));
    }
    expect(model.at(frames.length).board.rows[0]?.role).toBe("builder");
  });

  it("mounts only the requested table window", () => {
    const model = new SocietyBoardModel({ clock: () => 10_000 });
    for (let member = 0; member < 5_000; member += 1)
      model.apply(boardEvent(member, `member-${member}`));
    const view = model.view({ rows: 40 });
    const markup = renderToStaticMarkup(
      <SocietyMemberTable board={view} selectedMemberId={undefined} onSelect={() => undefined} />,
    );
    expect(view.totalRows).toBe(5_000);
    expect(markup.match(/data-testid="society-member-row"/g) ?? []).toHaveLength(40);
    expect(markup).toContain("Showing 1–40 of 5000");
  });

  it("never shows a member of an old log as stalled at a scrubbed position", () => {
    frame = 0;
    sequence = -1;
    const frames: StudioSocietyFrame[] = [
      event("agent.task.delegated", "root", { memberId: "ada", objective: "Build" }),
      event("agent.task.progress", "root", { memberId: "ada", text: "working" }),
      event("agent.task.completed", "root", { memberId: "ada", ok: true, summary: "done" }),
    ];
    const weekLater = 7 * 24 * 60 * 60 * 1_000;
    const model = new SocietyScreenModel({ clock: () => weekLater });
    model.setItems(frames);

    const middle = model.at(2);
    expect(middle.board.rows[0]?.status).toBe("running");
    expect(middle.board.needsYou).toEqual([]);
    expect(middle.board.swarmAlarm).toBeNull();
    expect(model.at(3).board.needsYou).toEqual([]);
  });

  it("keeps a few board checkpoints spanning the whole log, and every position equal to a fresh replay", () => {
    frame = 0;
    sequence = -1;
    const frames: StudioSocietyFrame[] = [];
    for (let index = 0; index < 6_000; index += 1)
      frames.push(
        event("agent.task.progress", "root", {
          memberId: `member-${index % 50}`,
          text: `line ${index}`,
        }),
      );
    const model = new SocietyScreenModel({ clock: () => 10_000 });
    model.setItems(frames);
    const checkpoints = (
      model as unknown as { readonly checkpoints: readonly { readonly position: number }[] }
    ).checkpoints;
    expect(checkpoints.length).toBeLessThanOrEqual(8);
    expect(checkpoints[0]!.position).toBeLessThanOrEqual(1_024);
    for (const position of [1, 700, 2_049, 3_333, 5_999]) {
      const fresh = new SocietyBoardModel({ clock: () => 10_000, watchdogClock: "events" });
      for (const item of frames.slice(0, position)) {
        if (item.type !== "event") continue;
        fresh.apply({
          protocol: SOCIETY_BOARD_EVENT_PROTOCOL,
          runId: item.runId,
          sequence: item.sequence,
          timestamp: item.timestamp,
          kind: item.kind,
          nodeId: item.nodeId,
          metadata: item.metadata as never,
        });
      }
      expect(model.at(position).board).toEqual(fresh.view({ rows: 40 }));
    }
  });

  it("judges a settled run at its last event even at the end position", () => {
    frame = 0;
    sequence = -1;
    // The run ended with a member still running (it was stopped from outside): opened a week later, nothing stalls.
    const frames: StudioSocietyFrame[] = [
      event("agent.task.delegated", "root", { memberId: "ada", objective: "Build" }),
      event("agent.task.progress", "root", { memberId: "ada", text: "working" }),
      {
        ...base,
        type: "end",
        frame: ++frame,
        after: sequence,
        succeeded: false,
        reason: "stopped",
        events: sequence + 1,
      },
    ];
    const weekLater = 7 * 24 * 60 * 60 * 1_000;
    const model = new SocietyScreenModel({ clock: () => weekLater });
    model.setItems(frames);
    const end = model.at(frames.length);
    expect(end.board.rows[0]?.status).toBe("running");
    expect(end.board.needsYou).toEqual([]);
    expect(end.board.swarmAlarm).toBeNull();
    // A live run with no end frame is still judged at the wall clock.
    const live = new SocietyScreenModel({ clock: () => weekLater });
    live.setItems(frames.slice(0, 2));
    expect(live.at(2).board.needsYou).toEqual(["ada"]);
  });
});

describe("countedSpendWords", () => {
  it.each([
    [{ tokens: null, usd: null, partial: false }, "Spend not reported"],
    [{ tokens: 813, usd: null, partial: false }, "813 tok · cost not reported"],
    [{ tokens: 12_345, usd: 0.0421, partial: false }, "$0.0421 · 12,345 tok"],
    [{ tokens: null, usd: 1.5, partial: false }, "$1.5000"],
    [{ tokens: 0, usd: 0, partial: false }, "$0.0000 · 0 tok"],
    [{ tokens: 3, usd: 0.00000045, partial: false }, "<$0.0001 · 3 tok"],
    [{ tokens: 813, usd: 0.0042, partial: true }, "$0.0042 · 813 tok · part not reported"],
  ])("%j is %s", (spend, words) => {
    expect(countedSpendWords(spend)).toBe(words);
  });
});

describe("what the board says a society spent", () => {
  const start = (): StudioSocietyFrame => {
    frame = 0;
    sequence = -1;
    return {
      ...base,
      type: "start",
      frame: ++frame,
      after: -1,
      goal: "Pick a caterer",
      rootNodeId: "root",
      candidates: [
        { id: "ada", name: "Ada" },
        { id: "ben", name: "Ben" },
      ],
    };
  };
  const task = (memberId: string, id: string, spent: Record<string, unknown> = {}) => [
    event("agent.task.delegated", "root", { memberId, taskId: id, objective: `Do ${id}` }),
    event("agent.task.completed", "root", { memberId, taskId: id, ok: true, ...spent }),
  ];
  const table = (frames: StudioSocietyFrame[]) => {
    const { board, boardMembers, fold } = new SocietyScreenModel({ clock: () => 10_000 })
      .setItems(frames)
      .at(frames.length);
    // The rows as the canvas makes them: the members of the map, in a copy of the view.
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(
      <SocietyMemberTable
        board={{ ...board, rows: [...boardMembers.values()] }}
        ended={fold.ended}
        selectedMemberId={undefined}
        onSelect={() => undefined}
      />,
    );
    return {
      spend: [...host.querySelectorAll('[data-testid="society-row-spend"]')].map(
        (cell) => cell.textContent,
      ),
      total: host.querySelector('[data-testid="society-members-spend"]')?.textContent,
      tasks: [...host.querySelectorAll('[data-testid="society-row-task"]')].map(
        (line) => line.textContent,
      ),
      held: [...boardMembers.values()].map((member) => societyMemberDetail(member)?.held),
      text: host.textContent,
    };
  };

  it("says Spend not reported, and never a zero, while no event carried a figure", () => {
    const shown = table([start(), ...task("ada", "t1")]);
    expect(shown.spend).toEqual(["Spend not reported", "Spend not reported"]);
    expect(shown.total).toBe("All members: Spend not reported");
    expect(shown.text).not.toContain("$0.0000");
  });

  it("adds up the tokens and cost the events carried, by member and for all", () => {
    const shown = table([
      start(),
      ...task("ada", "t1", { tokens: 800, costUsd: 0.004 }),
      ...task("ada", "t2", { tokens: 200, costUsd: 0.001 }),
      ...task("ben", "t3", { tokens: 50, costUsd: 0.0005 }),
    ]);
    expect(shown.spend).toEqual(["$0.0050 · 1,000 tok", "$0.0005 · 50 tok"]);
    expect(shown.total).toBe("All members: $0.0055 · 1,050 tok");
  });

  it("says a part is not counted when one finished task brought no figure", () => {
    const shown = table([
      start(),
      ...task("ada", "t1", { tokens: 800, costUsd: 0.004 }),
      ...task("ada", "t2"),
    ]);
    expect(shown.spend[0]).toBe("$0.0040 · 800 tok · part not reported");
  });

  it("waits for the last of two tasks done at the same time before it says a part is not counted", () => {
    const given = (id: string) =>
      event("agent.task.delegated", id, { memberId: "ada", taskId: id, objective: id });
    const done = (id: string, spent: Record<string, unknown> = {}) =>
      event("agent.task.completed", id, { memberId: "ada", taskId: id, ok: true, ...spent });
    const both = [start(), given("kokken"), given("gryta"), done("kokken")];
    expect(table(both).spend[0]).toBe("Spend not reported");
    const counted = [...both, done("gryta", { tokens: 30, costUsd: 0.003 })];
    expect(table(counted).spend[0]).toBe("$0.0030 · 30 tok");
    expect(table([...counted, given("k2"), done("k2")]).spend[0]).toBe(
      "$0.0030 · 30 tok · part not reported",
    );
  });

  it("names every open task of a member, which one is paused, and that the society is held", () => {
    const frames = [
      start(),
      event("agent.task.delegated", "kokken", {
        memberId: "ada",
        taskId: "k1",
        objective: "Kokken",
      }),
      event("agent.control", "kokken", { memberId: "ada", taskId: "k1", action: "paused" }),
      event("agent.task.delegated", "gryta", { memberId: "ada", taskId: "g1", objective: "Gryta" }),
      event("agent.control", "root", { action: "held", scope: "swarm" }),
    ];
    const shown = table(frames);
    expect(shown.tasks).toEqual(["Kokken (paused)", "Gryta"]);
    expect(shown.held).toEqual([true, true]);
    expect(
      table([...frames, event("agent.control", "root", { action: "released", scope: "swarm" })])
        .held,
    ).toEqual([false, false]);
  });

  it("knows a stopped task from a failed one, whichever event comes first", () => {
    const stopped = (last: StudioSocietyFrame[]) => {
      const frames = [
        start(),
        event("agent.task.delegated", "root", {
          memberId: "ada",
          taskId: "t1",
          objective: "Do t1",
        }),
        event("agent.control", "root", { memberId: "ada", taskId: "t1", action: "stopping" }),
        ...last,
      ];
      const { boardMembers } = new SocietyScreenModel().setItems(frames).at(frames.length);
      return societyMemberDetail(boardMembers.get("ada")!)!.tasks.map((item) => item.state);
    };
    const failed = { memberId: "ada", taskId: "t1", ok: false };
    const stop = { memberId: "ada", taskId: "t1", action: "stopped" };
    expect(
      stopped([
        event("agent.control", "root", stop),
        event("agent.task.completed", "root", failed),
      ]),
    ).toEqual(["stopped"]);
    expect(
      stopped([
        event("agent.task.completed", "root", failed),
        event("agent.control", "root", stop),
      ]),
    ).toEqual(["stopped"]);
  });

  it("shows the same tasks, pauses and spend at a scrubbed position as a fresh replay up to it", () => {
    const frames = [start()];
    for (let index = 0; index < 700; index += 1) {
      const id = `t${index}`;
      const memberId = index % 2 === 0 ? "ada" : "ben";
      frames.push(...task(memberId, id, index % 3 === 0 ? { tokens: 1, costUsd: 0.001 } : {}));
      if (index % 5 === 0)
        frames.push(event("agent.control", "root", { memberId, taskId: id, action: "paused" }));
      if (index % 7 === 0)
        frames.push(event("agent.control", "root", { memberId, taskId: id, action: "resumed" }));
      if (index % 11 === 0)
        frames.push(event("agent.control", "root", { action: index % 2 ? "held" : "released" }));
    }
    const detailsAt = (model: SocietyScreenModel, position: number) =>
      [...model.at(position).boardMembers.values()].map(societyMemberDetail);
    const model = new SocietyScreenModel().setItems(frames);
    for (const position of [1, 255, 257, 800, 1_300, frames.length - 1, frames.length])
      expect(detailsAt(model, position)).toEqual(
        detailsAt(new SocietyScreenModel().setItems(frames.slice(0, position)), position),
      );
  });
});
