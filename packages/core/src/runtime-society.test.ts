import { describe, expect, it } from "vitest";
import {
  RuntimeSociety,
  formRoster,
  buildMemberPrompt,
  OMEGA_RUNTIME_SOCIETY_PROTOCOL,
  MIN_SOCIETY_MEMBERS,
  MAX_SOCIETY_MEMBERS,
  NEUTRAL_CONFIDENCE,
  type MemberSpec,
  type SocietyMemberRunner,
} from "./runtime-society.js";

const TASK = "fix the failing extract-elf integration test without touching the public API";

const MEMBERS: readonly MemberSpec[] = [
  { id: "alice", role: "implementer" },
  { id: "bob", role: "critic" },
];

/** A deterministic, offline runner returning canned text per member id. */
function cannedRunner(byId: Readonly<Record<string, string>>): SocietyMemberRunner {
  return async (memberId: string) => byId[memberId] ?? "";
}

describe("RuntimeSociety — one collaborative round over a tiny society", () => {
  it("happy path: a 2-member round calls run for each member and merges both contributions", async () => {
    const calls: string[] = [];
    const run: SocietyMemberRunner = async (memberId, prompt) => {
      calls.push(memberId);
      // prove the role-framed prompt is actually threaded through to the runner
      expect(prompt).toContain(TASK);
      return memberId === "alice" ? "patch: guard the null branch" : "review: looks correct, add a test";
    };
    const society = new RuntimeSociety();
    const r = await society.collaborate({ task: TASK, members: MEMBERS, run });

    expect(r.ran).toBe(true);
    // run() was invoked once per formed member.
    expect(calls).toEqual(["alice", "bob"]);
    // Both contributions survive and are present in the merged artifact.
    expect(r.contributions.map((c) => c.member).sort()).toEqual(["alice", "bob"]);
    expect(r.merged).toContain("patch: guard the null branch");
    expect(r.merged).toContain("review: looks correct, add a test");
    // Merge used the society-runtime separator (real fusion), not a bare concat.
    expect(r.merged).toContain("\n---\n");
    expect(r.summary).toContain("2 contributed");
  });

  it("confidence weighting from society-runtime fusion merges the higher-confidence role FIRST", async () => {
    const society = new RuntimeSociety({ roleConfidence: { critic: 0.9, implementer: 0.2 } });
    const run = cannedRunner({ alice: "IMPL-OUTPUT", bob: "CRITIC-OUTPUT" });
    const r = await society.collaborate({ task: TASK, members: MEMBERS, run });

    expect(r.ran).toBe(true);
    // critic (0.9) outranks implementer (0.2) → bob's contribution is ordered first.
    expect(r.contributions[0]?.member).toBe("bob");
    expect(r.merged.indexOf("CRITIC-OUTPUT")).toBeLessThan(r.merged.indexOf("IMPL-OUTPUT"));
  });

  it("fail-soft: a member runner that THROWS is skipped; the round still completes", async () => {
    const run: SocietyMemberRunner = async (memberId) => {
      if (memberId === "bob") throw new Error("worker crashed mid-turn");
      return "alice solo contribution";
    };
    const society = new RuntimeSociety();
    // collaborate must not reject even though bob throws.
    const r = await society.collaborate({ task: TASK, members: MEMBERS, run });

    expect(r.ran).toBe(true);
    expect(r.contributions).toHaveLength(1);
    expect(r.contributions[0]?.member).toBe("alice");
    expect(r.merged).toBe("alice solo contribution");
    expect(r.summary).toContain("1 skipped");
  });

  it("boundary: returns ran:false when fewer than the minimum members are formed", async () => {
    const society = new RuntimeSociety();
    const run = cannedRunner({ alice: "x" });
    const r = await society.collaborate({
      task: TASK,
      members: [{ id: "alice", role: "implementer" }],
      run,
    });
    expect(r.ran).toBe(false);
    expect(r.merged).toBe("");
    expect(r.contributions).toHaveLength(0);
    expect(r.summary).toContain(`need ${MIN_SOCIETY_MEMBERS}`);
  });

  it("boundary: when EVERY member returns empty, ran is false with an honest summary", async () => {
    const society = new RuntimeSociety();
    const run = cannedRunner({ alice: "   ", bob: "" });
    const r = await society.collaborate({ task: TASK, members: MEMBERS, run });
    expect(r.ran).toBe(false);
    expect(r.summary).toContain("all failed/empty");
  });

  it("forms at most MAX_SOCIETY_MEMBERS and de-duplicates by id (formRoster)", () => {
    const roster = formRoster(
      [
        { id: "a", role: "r1" },
        { id: "a", role: "dupe" }, // duplicate id dropped
        { id: " ", role: "blank" }, // blank id dropped
        { id: "b", role: "r2" },
        { id: "c", role: "r3" },
        { id: "d", role: "r4" }, // trimmed by the 3-member cap
      ],
      MAX_SOCIETY_MEMBERS,
    );
    expect(roster.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(roster).toHaveLength(MAX_SOCIETY_MEMBERS);
  });

  it("a 3-member society runs all three and merges three contributions", async () => {
    const three: readonly MemberSpec[] = [
      { id: "a", role: "researcher" },
      { id: "b", role: "implementer" },
      { id: "c", role: "critic" },
    ];
    const ran: string[] = [];
    const run: SocietyMemberRunner = async (id) => {
      ran.push(id);
      return `out-${id}`;
    };
    const r = await new RuntimeSociety().collaborate({ task: TASK, members: three, run });
    expect(ran).toEqual(["a", "b", "c"]);
    expect(r.contributions).toHaveLength(3);
    expect(r.merged).toContain("out-a");
    expect(r.merged).toContain("out-b");
    expect(r.merged).toContain("out-c");
  });

  it("is deterministic: identical input + options ⇒ identical merged + contributions + summary", async () => {
    const mk = () => new RuntimeSociety({ roleConfidence: { critic: 0.8 } });
    const run = cannedRunner({ alice: "A", bob: "B" });
    const a = await mk().collaborate({ task: TASK, members: MEMBERS, run });
    const b = await mk().collaborate({ task: TASK, members: MEMBERS, run });
    expect(a.merged).toEqual(b.merged);
    expect(a.contributions).toEqual(b.contributions);
    expect(a.summary).toEqual(b.summary);
  });

  it("buildMemberPrompt threads the role and task; carries protocol + neutral default", () => {
    const p = buildMemberPrompt(TASK, "critic");
    expect(p).toContain('"critic"');
    expect(p).toContain(TASK);
    // empty role falls back to a contributor framing, never an empty quote
    expect(buildMemberPrompt(TASK, "")).toContain('"contributor"');
    expect(OMEGA_RUNTIME_SOCIETY_PROTOCOL).toBe("omega-runtime-society/v0");
    expect(NEUTRAL_CONFIDENCE).toBe(0.5);
  });

  it("fail-soft: collaborate never throws even when the task is empty", async () => {
    const r = await new RuntimeSociety().collaborate({
      task: "   ",
      members: MEMBERS,
      run: cannedRunner({ alice: "A", bob: "B" }),
    });
    expect(r.ran).toBe(false);
    expect(r.summary).toContain("no task");
  });
});
