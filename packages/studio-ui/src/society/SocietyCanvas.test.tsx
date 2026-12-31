// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SOCIETY_BOARD_EVENT_PROTOCOL,
  SocietyBoardModel,
  STUDIO_SOCIETY_PROTOCOL,
  type SocietyBoardEvent,
  type StudioSocietyFold,
  type StudioSocietyFrame,
} from "@omega/studio-protocol/client";
import { NEEDS_YOU_RAIL_ROWS, SocietyCanvas } from "./SocietyCanvas.js";
import { SocietyPanel } from "./SocietyPanel.js";
import { SocietyScreenModel } from "./society-model.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MEMBERS = 5_000;
const NOW = 10_000;

function memberEvent(sequence: number, memberId: string, failed: boolean): SocietyBoardEvent {
  return {
    protocol: SOCIETY_BOARD_EVENT_PROTOCOL,
    runId: "run",
    sequence,
    timestamp: new Date(NOW - 1 + sequence / MEMBERS).toISOString(),
    kind: failed ? "agent.task.completed" : "agent.task.progress",
    nodeId: "root",
    metadata: failed ? { memberId, ok: false } : { memberId, text: `line-${sequence}` },
  };
}

/** A live swarm of 5,000 members; with `failEvery`, every such member has failed and needs you. */
function swarm(failEvery?: number): SocietyBoardModel {
  const model = new SocietyBoardModel({ clock: () => NOW });
  for (let member = 0; member < MEMBERS; member += 1)
    model.apply(
      memberEvent(member, `member-${member}`, failEvery !== undefined && member % failEvery === 0),
    );
  return model;
}

function fold(society: string, frames: number): StudioSocietyFold {
  return {
    society,
    goal: "ship",
    rootNodeId: "root",
    nodes: [],
    members: [],
    roles: [],
    frames,
    events: frames,
    lastSequence: frames - 1,
    contiguous: true,
    ended: false,
    succeeded: null,
    reason: null,
  };
}

function canvas(model: SocietyBoardModel, society: string, frames: number): ReactElement {
  return (
    <SocietyCanvas
      fold={fold(society, frames)}
      board={model.view({ rows: 40, now: NOW })}
      boardMembers={model.members}
      selectedMemberId={undefined}
      onSelect={() => undefined}
      empty="No society yet."
    />
  );
}

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined)
    await act(async () => {
      root!.unmount();
    });
  host?.remove();
  root = undefined;
  host = undefined;
});

async function render(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
  return host;
}

async function rerender(element: ReactElement): Promise<void> {
  await act(async () => {
    root!.render(element);
  });
}

const windowText = (): string | null | undefined =>
  host?.querySelector('[data-testid="society-member-window"]')?.textContent;

describe("SocietyCanvas", () => {
  it("keeps the page the reader chose while the swarm runs, and starts a new society at its first page", async () => {
    const model = swarm();
    await render(canvas(model, "swarm", 1));
    expect(windowText()).toBe("Showing 1–40 of 5000");
    const next = [...host!.querySelectorAll("button")].find(
      (button) => button.textContent === "Next",
    );
    expect(next).toBeDefined();
    await act(async () => {
      next!.click();
    });
    expect(windowText()).toBe("Showing 41–80 of 5000");

    // The next live frames: a member reports progress and a new member joins.
    model.apply(memberEvent(MEMBERS, "member-7", false));
    await rerender(canvas(model, "swarm", 2));
    model.apply(memberEvent(MEMBERS + 1, `member-${MEMBERS}`, false));
    await rerender(canvas(model, "swarm", 3));
    expect(windowText()).toBe(`Showing 41–80 of ${MEMBERS + 1}`);

    await rerender(canvas(swarm(), "another-swarm", 1));
    expect(windowText()).toBe("Showing 1–40 of 5000");
  });

  it(`draws at most ${NEEDS_YOU_RAIL_ROWS} Needs-you rows and counts the rest in one line`, async () => {
    const model = swarm(10);
    const needsYou = model.view({ rows: 40, now: NOW }).needsYouRows.length;
    expect(needsYou).toBeGreaterThanOrEqual(MEMBERS / 10);
    await render(canvas(model, "swarm", 1));
    const rail = host!.querySelector('[data-testid="society-needs-you"]');
    expect(rail?.querySelector("h2")?.textContent).toBe(`Needs you ${needsYou}`);
    expect(rail?.querySelectorAll(".society-needs-item")).toHaveLength(NEEDS_YOU_RAIL_ROWS);
    expect(rail?.querySelector('[data-testid="society-needs-you-more"]')?.textContent).toBe(
      `+${needsYou - NEEDS_YOU_RAIL_ROWS} more`,
    );
  });

  it("draws every Needs-you row, with no count line, when they fit", async () => {
    const model = swarm(MEMBERS / 5);
    const needsYou = model.view({ rows: 40, now: NOW }).needsYouRows.length;
    expect(needsYou).toBeLessThanOrEqual(NEEDS_YOU_RAIL_ROWS);
    await render(canvas(model, "swarm", 1));
    const rail = host!.querySelector('[data-testid="society-needs-you"]');
    expect(rail?.querySelectorAll(".society-needs-item")).toHaveLength(needsYou);
    expect(rail?.querySelector('[data-testid="society-needs-you-more"]')).toBeNull();
  });
});

/** Ben works, Ada is seated without a task, and Dee only bids. */
function smallSociety(): StudioSocietyFrame[] {
  const base = { protocol: STUDIO_SOCIETY_PROTOCOL, society: "s1" } as const;
  const bid = (frame: number, memberId: string, role: string, fitScore: number) =>
    ({
      ...base,
      type: "bid",
      frame,
      after: -1,
      nodeId: "root",
      goal: "Choose",
      role,
      memberId,
      outcome: "bid",
      fitScore,
      rationale: null,
    }) as const;
  const event = (frame: number, sequence: number, kind: string, metadata: object) =>
    ({
      ...base,
      type: "event",
      frame,
      after: sequence - 1,
      runId: "run",
      sequence,
      // Ten minutes apart: longer than a member may be silent before it counts as stalled.
      timestamp: new Date(sequence * 600_000).toISOString(),
      kind,
      nodeId: "root",
      metadata: metadata as never,
    }) as const;
  return [
    {
      ...base,
      type: "start",
      frame: 1,
      after: -1,
      goal: "Choose",
      rootNodeId: "root",
      candidates: [
        { id: "m-1", name: "Ada" },
        { id: "m-2", name: "Ben" },
        { id: "m-3", name: "Dee" },
      ],
    },
    bid(2, "m-1", "builder", 0.9),
    bid(3, "m-2", "critic", 0.8),
    bid(4, "m-3", "critic", 0.4),
    {
      ...base,
      type: "formed",
      frame: 5,
      after: -1,
      nodeId: "root",
      members: [
        { memberId: "m-1", role: "builder" },
        { memberId: "m-2", role: "critic" },
      ],
    },
    event(6, 0, "agent.task.delegated", { memberId: "m-2", subtaskId: "t1", objective: "Check" }),
    event(7, 1, "agent.task.completed", { memberId: "m-2", subtaskId: "t1", ok: true }),
    { ...base, type: "end", frame: 8, after: 1, succeeded: true, reason: null, events: 2 },
  ];
}

describe("SocietyCanvas, members without a task", () => {
  // The member panel asks whether it lies over the page; jsdom has no answer.
  beforeEach(() => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const show = async (
    position: number,
    frames = smallSociety(),
    model = new SocietyScreenModel({ clock: () => 0 }).setItems(frames),
  ): Promise<void> => {
    const state = model.at(position);
    const element = (
      <>
        <SocietyCanvas
          {...state}
          selectedMemberId={undefined}
          onSelect={() => undefined}
          empty=""
        />
        <SocietyPanel
          memberId="m-3"
          {...state}
          position={position}
          tab="cost"
          selectTab={() => undefined}
          close={() => undefined}
        />
      </>
    );
    await (root === undefined ? render(element) : rerender(element));
  };
  const rows = (): string[][] =>
    [...host!.querySelectorAll<HTMLTableRowElement>('[data-testid="society-member-row"]')].map(
      (row) => [...row.cells].slice(0, 3).map((cell) => cell.textContent ?? ""),
    );
  const teams = (): string[] =>
    [...host!.querySelectorAll('[data-testid="society-rollups"] > *')].map((box) =>
      [...box.children].map((part) => part.textContent).join(", "),
    );
  const panelStatus = () =>
    host!.querySelector('[data-testid="society-member-status"]')?.textContent;

  it("names every member, and gives a member that only bid no team", async () => {
    await show(4);
    expect(rows()).toEqual([
      ["Ada", "Waiting", "Unassigned"],
      ["Ben", "Waiting", "Unassigned"],
      ["Dee", "Waiting", "Unassigned"],
    ]);
    expect(teams()).toEqual(["unassigned, 3 members, 3 waiting"]);
  });

  it("calls only a member with a task running", async () => {
    await show(6);
    expect(rows()).toEqual([
      ["Ada", "No task yet", "builder"],
      ["Ben", "running", "critic"],
      ["Dee", "Waiting", "Unassigned"],
    ]);
    expect(teams()).toEqual([
      "builder, 1 member, 1 no task yet",
      "critic, 1 member, 1 running",
      "unassigned, 1 member, 1 waiting",
    ]);
  });

  it("calls nobody running or stalled once the society finished", async () => {
    await show(8);
    expect(rows()).toEqual([
      ["Ada", "No task yet", "builder"],
      ["Ben", "ok", "critic"],
      ["Dee", "Not chosen", "Unassigned"],
    ]);
    expect(teams()).toEqual([
      "builder, 1 member, 1 no task yet",
      "critic, 1 member, 1 ok",
      "unassigned, 1 member, 1 not chosen",
    ]);
    expect(panelStatus()).toBe("Not chosen");
  });

  it("keeps a member without a task out of Needs you, in a long run and after it", async () => {
    const needsYou = () =>
      host!.querySelector('[data-testid="society-needs-you"]')?.textContent ?? "";
    const frames = smallSociety();
    // Read live, long after everybody was last heard of: the watchdog calls all three silent.
    const model = new SocietyScreenModel({ clock: () => Date.now() + 3_600_000 });
    model.setItems(frames.slice(0, 6));
    expect(model.at(6).board.needsYou).toEqual(["m-1", "m-2", "m-3"]);
    await show(6, frames, model);
    expect(needsYou()).toBe("Needs you 1m-2stalled");
    expect(rows().map((row) => row[1])).toEqual(["No task yet", "stalled", "Waiting"]);

    // The same open page once the task and the society finished.
    model.setItems(frames);
    await show(8, frames, model);
    expect(needsYou()).toBe("Needs you 0Nothing needs attention.");
    expect(rows().map((row) => row[1])).toEqual(["No task yet", "ok", "Not chosen"]);
  });

  it("keeps a member's own state when its task was still open at the end", async () => {
    const frames = smallSociety().filter((frame) => frame.frame !== 7);
    await show(frames.length, frames);
    expect(rows()[1]).toEqual(["Ben", "running", "critic"]);
  });
});

describe("the board header's spend", () => {
  const task = (
    frame: number,
    kind: string,
    memberId: string,
    spent: object = {},
  ): StudioSocietyFrame => ({
    protocol: STUDIO_SOCIETY_PROTOCOL,
    society: "s1",
    type: "event",
    frame,
    after: frame - 2,
    runId: "run",
    sequence: frame - 1,
    timestamp: new Date(frame * 1_000).toISOString(),
    kind,
    nodeId: "root",
    metadata: { memberId, taskId: `${memberId}-task`, objective: "Build", ...spent },
  });
  const finished = (memberId: string, frame: number, spent: object = {}) => [
    task(frame, "agent.task.delegated", memberId),
    task(frame + 1, "agent.task.completed", memberId, { ok: true, ...spent }),
  ];
  /** Draws the canvas from the frames given so far; each call rerenders the same canvas. */
  const header = (frames: StudioSocietyFrame[]): (() => Promise<string | null | undefined>) => {
    const model = new SocietyScreenModel({ clock: () => NOW });
    return async () => {
      const state = model.setItems([...frames]).at(frames.length);
      const element = (
        <SocietyCanvas
          {...state}
          selectedMemberId={undefined}
          onSelect={() => undefined}
          empty=""
        />
      );
      await (root === undefined ? render(element) : rerender(element));
      return host!.querySelector('[data-testid="society-board-spend"]')?.textContent;
    };
  };

  it("adds up what the members reported, and follows later frames", async () => {
    const frames = finished("ada", 1, { tokens: 800, costUsd: 0.004 });
    const read = header(frames);
    expect(await read()).toBe("$0.0040 · 800 tok · no cap");
    frames.push(...finished("ben", 3, { tokens: 200, costUsd: 0.001 }));
    expect(await read()).toBe("$0.0050 · 1,000 tok · no cap");
  });

  it("says the spend was not reported when nobody reported one, never $0.0000", async () => {
    expect(await header(finished("ada", 1))()).toBe("Spend not reported · no cap");
  });

  it("says part is missing when one finished task reported nothing", async () => {
    const read = header([
      ...finished("ada", 1, { tokens: 800, costUsd: 0.004 }),
      ...finished("ben", 3),
    ]);
    expect(await read()).toBe("$0.0040 · 800 tok · part not reported · no cap");
  });

  it("reads a board with no member details by its totals, with a zero as not reported", async () => {
    await render(canvas(swarm(), "swarm", 1));
    expect(host!.querySelector('[data-testid="society-board-spend"]')?.textContent).toBe(
      "Spend not reported · no cap",
    );
  });
});
