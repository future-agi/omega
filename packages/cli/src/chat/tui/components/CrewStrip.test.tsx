import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import { CrewStrip } from "./CrewStrip.js";
import { buildCrewStrip } from "../crew-strip.js";
import { defaultTuiTheme } from "../theme.js";
import { foldSocietyTree } from "../../../society/fold-tree.js";
import type { SocietyEvent } from "../../../society/contract.js";

const CREW: SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "ship it" },
  { kind: "agent.start", nodeId: "root", agentId: "scout", label: "web-scout" },
  { kind: "agent.start", nodeId: "root", agentId: "coder", label: "coder" },
  { kind: "agent.end", nodeId: "root", agentId: "coder", ok: false, summary: "crashed" },
  { kind: "agent.start", nodeId: "root", agentId: "planner", label: "planner" },
  { kind: "agent.end", nodeId: "root", agentId: "planner", ok: true, summary: "done" },
];

describe("CrewStrip (W4-01 — thin shell over the pure crew model)", () => {
  it("renders one glyph per agent with its mood and label", () => {
    const model = buildCrewStrip(foldSocietyTree(CREW))!;
    const frame = render(<CrewStrip theme={defaultTuiTheme} model={model} />).lastFrame() ?? "";
    expect(frame).toContain("⧉ crew");
    expect(frame).toContain("● web-scout"); // working
    expect(frame).toContain("▲ coder"); // blocked (failed)
    expect(frame).toContain("✓ planner"); // done
  });

  it("renders nothing when the model has no members (belt-and-suspenders on the solo gate)", () => {
    const empty = { members: [], overflow: 0, working: 0, blocked: 0, done: 0, total: 0 };
    expect(render(<CrewStrip theme={defaultTuiTheme} model={empty} />).lastFrame() ?? "").toBe("");
  });

  it("shows the +N done overflow tail when the crew is capped", () => {
    const events: SocietyEvent[] = [{ kind: "plan", nodeId: "root", title: "big" }];
    for (let i = 0; i < 12; i++) {
      events.push({ kind: "agent.start", nodeId: "root", agentId: `d${i}`, label: `done-${i}` });
      events.push({ kind: "agent.end", nodeId: "root", agentId: `d${i}`, ok: true });
    }
    const model = buildCrewStrip(foldSocietyTree(events), { maxMembers: 8 })!;
    const frame = render(<CrewStrip theme={defaultTuiTheme} model={model} />).lastFrame() ?? "";
    expect(frame).toContain("+4 done");
  });

  it("says how many there are, first, when the line cannot name them all", () => {
    const events: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "big crew" },
      ...Array.from({ length: 500 }, (_, i): SocietyEvent => ({ kind: "agent.start", nodeId: "root", agentId: `m${i}`, label: `member-${i}` })),
      ...Array.from({ length: 100 }, (_, i): SocietyEvent => ({ kind: "agent.end", nodeId: "root", agentId: `m${i}`, ok: true })),
    ];
    const model = buildCrewStrip(foldSocietyTree(events))!;
    const frame = render(<CrewStrip theme={defaultTuiTheme} model={model} />).lastFrame() ?? "";
    expect(frame).toContain("⧉ crew 500 · 400 working");
    expect(frame.split("\n")).toHaveLength(1);
  });
});
