import { describe, it, expect } from "vitest";
import { buildCrewStrip, crewMood, CREW_GLYPH, type CrewStripModel } from "./crew-strip.js";
import { foldSocietyTree } from "../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyEvent } from "../../society/contract.js";

/** A three-agent society mid-run: two working, one done. */
const MIDRUN: SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "ship the parser fix" },
  { kind: "plan", nodeId: "research", parentId: "root", title: "research" },
  { kind: "plan", nodeId: "build", parentId: "root", title: "build" },
  { kind: "agent.start", nodeId: "research", agentId: "scout", label: "web-scout" },
  { kind: "agent.start", nodeId: "build", agentId: "coder", label: "coder" },
  { kind: "agent.start", nodeId: "build", agentId: "planner", label: "planner" },
  { kind: "agent.end", nodeId: "build", agentId: "planner", ok: true, summary: "plan ready" },
];

/** Same crew, but the coder FAILED — surfaces as the "blocked" mood. */
const WITH_FAILURE: SocietyEvent[] = [
  ...MIDRUN,
  { kind: "agent.end", nodeId: "build", agentId: "coder", ok: false, summary: "crashed" },
];

describe("crewMood — real society status → mood", () => {
  it("maps running→working, failed→blocked, ok→done", () => {
    expect(crewMood("running")).toBe("working");
    expect(crewMood("failed")).toBe("blocked");
    expect(crewMood("ok")).toBe("done");
  });
  it("each mood has a distinct glyph", () => {
    const glyphs = [CREW_GLYPH.working, CREW_GLYPH.blocked, CREW_GLYPH.done];
    expect(new Set(glyphs).size).toBe(3);
  });
});

describe("buildCrewStrip — the solo/zero-height gate", () => {
  it("returns undefined for no tree, the empty tree, or a rootless tree", () => {
    expect(buildCrewStrip(undefined)).toBeUndefined();
    expect(buildCrewStrip(EMPTY_SOCIETY_TREE)).toBeUndefined();
  });

  it("returns undefined for a SOLO turn (a single agent) — zero height when solo", () => {
    const solo = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "one thing" },
      { kind: "agent.start", nodeId: "root", agentId: "a1", label: "solo" },
    ]);
    expect(buildCrewStrip(solo)).toBeUndefined();
  });

  it("renders a model once there is more than one agent (a genuine crew)", () => {
    const model = buildCrewStrip(foldSocietyTree(MIDRUN));
    expect(model).toBeDefined();
    expect(model!.total).toBe(3);
  });
});

describe("buildCrewStrip — moods, glyphs, and tallies", () => {
  it("tallies working/blocked/done and stamps the right glyph per agent", () => {
    const model = buildCrewStrip(foldSocietyTree(MIDRUN))!;
    expect(model).toMatchObject({ working: 2, blocked: 0, done: 1, total: 3 });
    const byId = new Map(model.members.map((m) => [m.id, m]));
    expect(byId.get("scout")).toMatchObject({ mood: "working", glyph: "●", label: "web-scout" });
    expect(byId.get("coder")!.mood).toBe("working");
    expect(byId.get("planner")).toMatchObject({ mood: "done", glyph: "✓" });
  });

  it("surfaces a failed agent as the blocked mood with its attention glyph", () => {
    const model = buildCrewStrip(foldSocietyTree(WITH_FAILURE))!;
    expect(model.blocked).toBe(1);
    const coder = model.members.find((m) => m.id === "coder")!;
    expect(coder.mood).toBe("blocked");
    expect(coder.glyph).toBe("▲");
  });

  it("keeps members in stable document order", () => {
    const model = buildCrewStrip(foldSocietyTree(MIDRUN))!;
    expect(model.members.map((m) => m.id)).toEqual(["scout", "coder", "planner"]);
  });
});

describe("buildCrewStrip — the member cap never drops a live agent", () => {
  /** Build a crew of N done agents plus `live` running agents under one root. */
  const crewOf = (doneCount: number, liveCount: number): CrewStripModel | undefined => {
    const events: SocietyEvent[] = [{ kind: "plan", nodeId: "root", title: "big crew" }];
    for (let i = 0; i < doneCount; i++) {
      events.push({ kind: "agent.start", nodeId: "root", agentId: `d${i}`, label: `done-${i}` });
      events.push({ kind: "agent.end", nodeId: "root", agentId: `d${i}`, ok: true });
    }
    for (let i = 0; i < liveCount; i++) {
      events.push({ kind: "agent.start", nodeId: "root", agentId: `w${i}`, label: `work-${i}` });
    }
    return buildCrewStrip(foldSocietyTree(events), { maxMembers: 8 });
  };

  it("hides surplus DONE agents into a +N overflow tail, keeping the cap", () => {
    const model = crewOf(12, 0)!;
    expect(model.total).toBe(12);
    expect(model.members.length).toBe(8);
    expect(model.overflow).toBe(4);
    expect(model.members.every((m) => m.mood === "done")).toBe(true);
  });

  it("never drops a live agent even past the cap — every working agent stays visible", () => {
    const model = crewOf(4, 10)!;
    const liveShown = model.members.filter((m) => m.mood === "working");
    expect(liveShown.length).toBe(10); // all 10 live agents survive the cap
    expect(model.members.every((m) => m.mood === "working")).toBe(true); // done ones fully displaced
    expect(model.overflow).toBe(4);
  });

  it("has no overflow when the crew fits under the cap", () => {
    const model = buildCrewStrip(foldSocietyTree(MIDRUN))!;
    expect(model.overflow).toBe(0);
  });
});

describe("buildCrewStrip — label truncation", () => {
  it("truncates a long label with an ellipsis at the configured width", () => {
    const model = buildCrewStrip(
      foldSocietyTree([
        { kind: "plan", nodeId: "root", title: "t" },
        { kind: "agent.start", nodeId: "root", agentId: "a1", label: "a-very-long-agent-label" },
        { kind: "agent.start", nodeId: "root", agentId: "a2", label: "short" },
      ]),
      { labelWidth: 8 },
    )!;
    const a1 = model.members.find((m) => m.id === "a1")!;
    expect(a1.label.length).toBe(8);
    expect(a1.label.endsWith("…")).toBe(true);
    expect(model.members.find((m) => m.id === "a2")!.label).toBe("short");
  });

  it("falls back to a placeholder for an empty label", () => {
    const model = buildCrewStrip(
      foldSocietyTree([
        { kind: "plan", nodeId: "root", title: "t" },
        { kind: "agent.start", nodeId: "root", agentId: "a1", label: "   " },
        { kind: "agent.start", nodeId: "root", agentId: "a2", label: "real" },
      ]),
    )!;
    expect(model.members.find((m) => m.id === "a1")!.label).toBe("agent");
  });
});
