import { describe, expect, it } from "vitest";
import {
  createSocietyNarrator,
  createSocietyRunObserver,
  formatSocietyFallbackNote,
  formatSocietyRunTruthLine,
  planHeadline,
  type SocietyNarrationLine,
} from "./society-narration.js";
import type { SocietyEvent } from "../../society/contract.js";

function drive(events: readonly SocietyEvent[], cap?: number): SocietyNarrationLine[] {
  const out: SocietyNarrationLine[] = [];
  const narrate = createSocietyNarrator((line) => out.push(line), cap);
  for (const event of events) narrate(event);
  return out;
}

describe("society narration — conversational, not a big print", () => {
  it("a real task title becomes 'Team starting — <title>'", () => {
    expect(planHeadline("ship the release notes")).toBe("Team starting — ship the release notes");
  });

  it("an engine slogan does not dump as the headline", () => {
    expect(planHeadline("elastic society · members scale to the work (fork → solve → join)"))
      .toBe("Team starting — breaking the task down");
    const lines = drive([
      { kind: "plan", nodeId: "elastic-root", title: "elastic society · members scale to the work (fork → solve → join)" },
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toBe("Team starting — breaking the task down");
    expect(lines[0]!.text).not.toContain("fork");
    expect(lines[0]!.text).not.toContain("Planning the approach");
  });

  // Sweep flow f0012: the elastic lane printed "Team starting — …" itself, then the root plan event
  // printed it again — the second copy titled with modelInput, expanded @-mention bodies included.
  it("headlines the operator's request, never the root plan title (which carries file bodies)", () => {
    const out: SocietyNarrationLine[] = [];
    const narrate = createSocietyNarrator((line) => out.push(line), undefined, { rootHeadline: "review @src/index.ts and @README.md" });
    narrate({
      kind: "plan",
      nodeId: "root",
      title: "review @src/index.ts and @README.md\n\nReferenced files:\n<file path=\"src/index.ts\">\nexport const x = 1;\n</file>",
    });
    expect(out.map((line) => line.text)).toEqual(["Team starting — review @src/index.ts and @README.md"]);
  });

  it("stays silent on the root plan when the caller already posted the headline", () => {
    const out: SocietyNarrationLine[] = [];
    const narrate = createSocietyNarrator((line) => out.push(line), undefined, { rootHeadline: "compare the clients", rootHeadlinePosted: true });
    narrate({ kind: "plan", nodeId: "root", title: "compare the clients" });
    narrate({ kind: "plan", nodeId: "unit-1", parentId: "root", title: "client a" });
    narrate({ kind: "agent.start", agentId: "m1", nodeId: "unit-1", label: "member 1", task: "client a" } as SocietyEvent);
    expect(out.map((line) => line.text)).toEqual(["→ member 1 is on it — client a"]);
  });

  it("a rollup is a together-line, never a sigma dump", () => {
    const lines = drive([{ kind: "rollup", nodeId: "root", summary: "three options compared" }]);
    expect(lines[0]!.text).toBe("Together: three options compared");
    expect(lines[0]!.text).not.toMatch(/^Σ /);
  });
});

// X-6 (d) — "society/team narration tells the truth about what actually ran". The turn opens with
// "Team starting…"; without a closing line, a plan that collapsed to one member (or to none) still
// read like a team had worked.
describe("X-6 (d) society run truth", () => {
  function observe(events: readonly SocietyEvent[]): ReturnType<ReturnType<typeof createSocietyRunObserver>["truth"]> {
    const observer = createSocietyRunObserver();
    for (const event of events) observer.observe(event);
    return observer.truth();
  }

  it("the opening headline no longer promises concurrency before anything has run", () => {
    expect(planHeadline("elastic society · members scale to the work (fork → solve → join)"))
      .not.toContain("parallel");
  });

  it("counts only what the engine reported, and the narration cap cannot change the counts", () => {
    const events: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "compare three vendors" },
      { kind: "agent.start", nodeId: "n1", agentId: "a1", label: "researcher", task: "vendor A" },
      { kind: "agent.start", nodeId: "n2", agentId: "a2", label: "analyst", task: "vendor B" },
      { kind: "mesh", from: "researcher", to: "analyst", content: "pricing page is stale" },
      { kind: "agent.end", nodeId: "n1", agentId: "a1", ok: true, summary: "found it" },
      { kind: "agent.end", nodeId: "n2", agentId: "a2", ok: false, summary: "blocked" },
    ];
    // A cap of 1 narrates one line; the observer still sees every event.
    expect(drive(events, 1)).toHaveLength(1);
    expect(observe(events)).toMatchObject({
      planned: true,
      agentsStarted: 2,
      agentsFinished: 2,
      agentsFailed: 1,
      meshMessages: 1,
    });
  });

  it("says so when the plan collapsed to a single member", () => {
    const line = formatSocietyRunTruthLine(observe([
      { kind: "plan", nodeId: "root", title: "rewrite the file" },
      { kind: "agent.start", nodeId: "n1", agentId: "a1", label: "worker", task: "rewrite" },
      { kind: "agent.end", nodeId: "n1", agentId: "a1", ok: true },
    ]), 1);
    expect(line).toContain("1 agent ran (no fan-out on this turn)");
    expect(line).toContain("1 reported back");
    expect(line).not.toContain("the settled tree lists");
  });

  it("says so when no member lane ever reported running", () => {
    const line = formatSocietyRunTruthLine(observe([
      { kind: "plan", nodeId: "root", title: "do the thing" },
    ]));
    expect(line).toContain("no member lane reported running");
    expect(line).toContain("single agent");
  });

  it("names a disagreement between the settled tree and the live stream instead of hiding it", () => {
    const line = formatSocietyRunTruthLine(observe([
      { kind: "agent.start", nodeId: "n1", agentId: "a1", label: "worker", task: "x" },
    ]), 6);
    expect(line).toContain("the settled tree lists 6");
    expect(line).toContain("the live stream showed 1");
  });

  it("does not claim members reported back when none did", () => {
    const line = formatSocietyRunTruthLine(observe([
      { kind: "agent.start", nodeId: "n1", agentId: "a1", label: "worker", task: "x" },
      { kind: "agent.start", nodeId: "n2", agentId: "a2", label: "other", task: "y" },
    ]), 2);
    expect(line).toContain("2 agents ran");
    expect(line).toContain("None reported back before the turn ended");
  });
});

describe("the closing line counts members in one unit", () => {
  function observe(events: readonly SocietyEvent[]): ReturnType<ReturnType<typeof createSocietyRunObserver>["truth"]> {
    const observer = createSocietyRunObserver();
    for (const event of events) observer.observe(event);
    return observer.truth();
  }

  it("a member that runs in two plan steps is two members, as the settled tree counts it", () => {
    const events: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "team" },
      { kind: "agent.start", nodeId: "n1", agentId: "manager", label: "manager", task: "plan" },
      { kind: "agent.end", nodeId: "n1", agentId: "manager", ok: true },
      { kind: "agent.start", nodeId: "n2", agentId: "manager", label: "manager", task: "review" },
      { kind: "agent.end", nodeId: "n2", agentId: "manager", ok: true },
    ];
    expect(observe(events)).toMatchObject({ agentsStarted: 2, agentsFinished: 2, agentsFailed: 0 });
    const line = formatSocietyRunTruthLine(observe(events), 2);
    expect(line).toContain("2 agents ran. 2 reported back.");
    expect(line).not.toContain("the settled tree lists");
  });

  it("a member that ends more than once in one step counts once, with its latest outcome", () => {
    const truth = observe([
      { kind: "agent.start", nodeId: "n1", agentId: "writer", label: "technical-writer", task: "draft" },
      { kind: "agent.end", nodeId: "n1", agentId: "writer", ok: false },
      { kind: "agent.end", nodeId: "n1", agentId: "writer", ok: false },
      { kind: "agent.end", nodeId: "n1", agentId: "writer", ok: true },
      { kind: "agent.start", nodeId: "n2", agentId: "editor", label: "editor", task: "edit" },
      { kind: "agent.end", nodeId: "n2", agentId: "editor", ok: false },
    ]);
    expect(truth).toMatchObject({ agentsStarted: 2, agentsFinished: 2, agentsFailed: 1 });
    expect(truth.agentsFinished).toBeLessThanOrEqual(truth.agentsStarted);
  });
});

describe("the note when the team did not deliver", () => {
  it("does not claim completed work when no member finished", () => {
    for (const gateHeldAnswer of [true, false]) {
      for (const hasCandidate of [true, false]) {
        const note = formatSocietyFallbackNote({ gateHeldAnswer, hasCandidate, completedAgents: 0 });
        expect(note).not.toMatch(/completed work|finished its members/);
        expect(note).toContain("no member finished its work");
      }
    }
  });

  it("control: with a finished member the notes are unchanged", () => {
    expect(formatSocietyFallbackNote({ gateHeldAnswer: true, hasCandidate: true, completedAgents: 1 }))
      .toBe("The team stopped before an accepted integrated deliverable — answering directly from its completed work.");
    expect(formatSocietyFallbackNote({ gateHeldAnswer: false, hasCandidate: true, completedAgents: 2 }))
      .toContain("synthesizing its completed work directly instead");
    expect(formatSocietyFallbackNote({ gateHeldAnswer: false, hasCandidate: false, completedAgents: 2 }))
      .toContain("merge-pending");
  });
});
