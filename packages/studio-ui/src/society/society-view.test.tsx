// The society view's pure parts and its member panel: lanes follow the order rosters named the roles, members no
// roster names sit last ("No role yet" while it runs), the panel shows bids, the held task, the last 20 messages
// newest first, and the work it did. Hand-written frames folded by the protocol's fold (deterministic).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { foldStudioSociety, STUDIO_SOCIETY_PROTOCOL, type StudioSocietyFrame } from "@omega/studio-protocol/client";
import type { PanelTab } from "../router/routes.js";
import { laneMembers } from "./SocietyCanvas.js";
import { SocietyPanel } from "./SocietyPanel.js";
import { frameWords, noRoleWord } from "./society-words.js";

const base = { protocol: STUDIO_SOCIETY_PROTOCOL, society: "s1" } as const;
let n = 0;
let seq = -1;
const event = (kind: string, nodeId: string, metadata: Record<string, unknown>): StudioSocietyFrame => {
  seq += 1;
  return { ...base, frame: ++n, after: seq - 1, type: "event", runId: "r", sequence: seq, timestamp: "2026-10-14T00:00:00.000Z", kind, nodeId,
    metadata: metadata as never };
};
const FRAMES: StudioSocietyFrame[] = [
  { ...base, frame: ++n, after: -1, type: "start", goal: "Pick a vendor", rootNodeId: "root",
    candidates: [{ id: "cy", name: "Cy" }, { id: "ada", name: "Ada" }, { id: "dee", name: "Dee" }] },
  { ...base, frame: ++n, after: -1, type: "bid", nodeId: "root", goal: "Pick a vendor", role: "researcher", memberId: "cy", outcome: "bid", fitScore: 94,
    rationale: "fits" },
  { ...base, frame: ++n, after: -1, type: "bid", nodeId: "root", goal: "Pick a vendor", role: "critic", memberId: "dee", outcome: "abstained", fitScore: null,
    rationale: null },
  ...Array.from({ length: 12 }, (_, index) => [
    event("agent.task.delegated", "root", { memberId: "cy", subtaskId: `subtask-${index}`, objective: `Look up quote ${index}` }),
    event("agent.task.completed", "root", { memberId: "cy", subtaskId: `subtask-${index}`, ok: true, summary: `QUOTE ${index}` })
  ]).flat(),
  event("agent.task.delegated", "root", { memberId: "cy", subtaskId: "subtask-last", objective: "Recommend one vendor" }),
  event("agent.task.progress", "root", { memberId: "cy", subtaskId: "subtask-last", text: "RECOMMEND Acme" })
];
const formed: StudioSocietyFrame = { ...base, frame: ++n, after: seq, type: "formed", nodeId: "root",
  members: [{ memberId: "cy", role: "researcher" }, { memberId: "ada", role: "implementer" }] };

const panel = (tab: PanelTab, frames = [...FRAMES, formed]) => renderToStaticMarkup(
  <SocietyPanel memberId="cy" fold={foldStudioSociety(frames)} position={frames.length} tab={tab} selectTab={() => undefined} close={() => undefined} />
);

describe("the society view (hand-written frames, deterministic)", () => {
  it("puts members in role lanes in roster order, with the members no roster names last", () => {
    const before = foldStudioSociety(FRAMES);
    expect(laneMembers(before).map((lane) => [lane.role, lane.members.map((member) => member.memberId)])).toEqual([[null, ["cy", "ada", "dee"]]]);
    expect(noRoleWord(before.ended)).toBe("No role yet");
    const after = foldStudioSociety([...FRAMES, formed]);
    expect(laneMembers(after).map((lane) => [lane.role, lane.members.map((member) => member.memberId)])).toEqual([
      ["researcher", ["cy"]], ["implementer", ["ada"]], [null, ["dee"]]
    ]);
    expect(noRoleWord(true)).toBe("No role");
  });

  it("the member panel shows its role, held task, bids, the last 20 messages newest first, and its work", () => {
    const member = panel("member");
    expect(member).toContain("Researcher");
    expect(member).toContain("Holds Recommend one vendor in the society");
    expect(member).toContain("Bid 94 for researcher");
    const messages = panel("messages");
    const kinds = [...messages.matchAll(/data-sequence="(\d+)"/g)].map((match) => Number(match[1]));
    expect(kinds).toHaveLength(20);
    expect(kinds).toEqual([...kinds].sort((a, b) => b - a));
    expect(messages).toContain("Wrote: RECOMMEND Acme");
    expect(messages).toContain("The last 20 of 26.");
    const cost = panel("cost");
    expect(cost).toContain("13 given · 12 done");
    expect(cost).toContain("14 characters");
    expect(cost).toContain("carry no tokens and no cost for this member");
    expect(renderToStaticMarkup(<SocietyPanel memberId="nobody" fold={foldStudioSociety(FRAMES)} position={3} tab={undefined}
      selectTab={() => undefined} close={() => undefined} />)).toContain("not in the society at event 3");
  });

  it("says what each frame did in words, never an internal event name", () => {
    const fold = foldStudioSociety([...FRAMES, formed]);
    expect(frameWords(fold, FRAMES[0]!)).toBe("The society started with 3 candidates");
    expect(frameWords(fold, FRAMES[1]!)).toBe("Cy bid 94 for researcher");
    expect(frameWords(fold, FRAMES[2]!)).toBe("Dee abstained on critic");
    expect(frameWords(fold, FRAMES[3]!)).toBe("Cy was given a task in the society");
    expect(frameWords(fold, formed)).toBe("Cy (researcher), Ada (implementer) formed the society");
    for (const frame of FRAMES) expect(frameWords(fold, frame)).not.toMatch(/agent\.|_/);
  });
});
