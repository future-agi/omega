import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyCandidate, type SocietyRuntimeOptions } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import { createDissentRegister } from "./harness-os/society/dissent.js";
import { createSocietyDissentRecorder } from "./society-dissent-wiring.js";
import type { SocietyDebateRecord } from "./society-debate.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify validate critic review" }
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
  { name: "critic", description: "test verify validate", required: true }
];
const PLAN = [
  { id: "answer", objective: "What is six times seven?", role: "explore", dependsOn: [], successCriterion: "one number" },
  { id: "check", objective: "Check the number", role: "review", dependsOn: ["answer"], successCriterion: "checked" }
];

function run(answers: Record<string, string>, extra: Partial<SocietyRuntimeOptions> = {}) {
  return runSociety("Six times seven", CANDIDATES, { societyId: "dissent-society" }, {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    workerExecutor: async ({ assignee, subtaskId }) => (subtaskId === "check" ? "checked" : answers[assignee] ?? "42"),
    assignmentPolicy: "debate",
    debateRounds: 1,
    maxPeerRounds: 0,
    ...extra
  });
}

describe("debate dissent reaches the final answer", () => {
  it("a debater outvoted 2 to 1 is raised as a dissent, disposed overruled, and sits in the minority report on the answer", async () => {
    const result = await run({ "agent-alpha": "42", "agent-beta": "42", "agent-gamma": "41" }, { dissent: { enabled: true } });
    expect(result.debates?.[0]?.winner.answer).toBe("42");
    expect(result.dissent).toBeDefined();
    const dissent = result.dissent!;
    expect(dissent.records).toHaveLength(1);
    expect(dissent.records[0]).toMatchObject({ severity: "objection", status: "open", raisedBy: { id: "agent-gamma" }, targetClaim: "42" });
    expect(dissent.synthesis.dissentsConsidered).toEqual([expect.objectContaining({ dissentId: dissent.records[0]!.id, disposition: "overruled" })]);
    expect(dissent.minorityReport).toEqual([expect.objectContaining({ position: expect.stringContaining("41"), whyNotAdopted: expect.any(String) })]);
    // survives to the answer a reader gets
    expect(result.mergedArtifact).toContain("42");
    expect(result.mergedArtifact).toMatch(/Minority report \(1 dissenting answer not adopted\):\n- agent-gamma: .*41/);
  });

  it("unanimous debates leave no dissent and the artifact untouched", async () => {
    const plain = await run({});
    const watched = await run({}, { dissent: { enabled: true } });
    expect(watched.dissent).toBeUndefined();
    expect(watched.mergedArtifact).toBe(plain.mergedArtifact);
  });

  it("without the option the disagreement is not captured", async () => {
    const result = await run({ "agent-gamma": "41" });
    expect(result.dissent).toBeUndefined();
    expect(result.mergedArtifact).not.toContain("Minority report");
  });

  it("a durable register keeps the dissent open on disk after the run", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-dissent-"));
    try {
      const filePath = path.join(dir, "dissent.jsonl");
      const register = createDissentRegister({ societyId: "dissent-society", filePath });
      await run({ "agent-gamma": "41" }, { dissent: { enabled: true, register } });
      const reborn = createDissentRegister({ societyId: "dissent-society", filePath });
      expect(reborn.listOpen()).toHaveLength(1);
      expect(reborn.listOpen()[0]!.raisedBy.id).toBe("agent-gamma");
      expect(await readFile(filePath, "utf8")).toContain("dissent.raised");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a debate record without clusters (built before they existed, or by hand)", () => {
  it("compares the answers' text instead of throwing: only the debater whose answer differs is raised", () => {
    const recorder = createSocietyDissentRecorder("s1", { enabled: true });
    const record = {
      subtaskId: "q", owner: "a", debaters: ["a", "b", "c"],
      rounds: [{ round: 1, answers: [{ memberId: "a", answer: "Sydney." }, { memberId: "b", answer: "Canberra." }, { memberId: "c", answer: "  sydney. " }] }],
      winner: { memberId: "a", answer: "Sydney.", votes: 2, majority: true },
      decidedBy: "vote"
    } as unknown as SocietyDebateRecord;
    expect(() => recorder.recordDebate(record)).not.toThrow();
    const finalized = recorder.finalize({ societyId: "s1", mergedArtifact: "Sydney." });
    expect(finalized?.outcome.records.map((dissent) => dissent.raisedBy.id)).toEqual(["b"]);
  });
});

describe("the skeptic: an artifact the criterion verifier did not confirm is carried as a dissent", () => {
  it("raises an objection against the artifact, carries it unresolved, and puts it in the minority report", async () => {
    const result = await run({}, {
      assignmentPolicy: "direct",
      dissent: { enabled: true },
      workerCriterionVerifier: ({ subtaskId }) => ({
        satisfied: subtaskId !== "answer",
        evidence: [{ toolResultId: `tool-${subtaskId}`, toolName: "file_read", resultSha256: "a".repeat(64) }],
        reason: subtaskId === "answer" ? "no tool output shows 42" : "exact criterion established"
      })
    });
    expect(result.dissent).toBeDefined();
    const dissent = result.dissent!;
    const fromVerifier = dissent.records.filter((r) => r.raisedBy.id === "criterion-verifier");
    expect(fromVerifier).toHaveLength(1);
    expect(fromVerifier[0]).toMatchObject({ severity: "objection", status: "open" });
    expect(fromVerifier[0]!.grounds).toContain("no tool output shows 42");
    expect(dissent.synthesis.dissentsConsidered.find((d) => d.dissentId === fromVerifier[0]!.id)).toMatchObject({ disposition: "carried-unresolved" });
    expect(result.mergedArtifact).toMatch(/Minority report \(1 dissenting answer not adopted\):\n- criterion-verifier: .*no tool output shows 42/);
  });
});
