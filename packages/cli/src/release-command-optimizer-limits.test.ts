// `omega release create` reads a hand-made optimizer file in its short form (ids and scores, no full candidates).
// The release records a candidate verdict only when that file holds every number the verdict is made of: both limits
// and both scores. A number the file does not hold is not recorded as a bar or a win.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseCommand } from "./release-command.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-release-optimizer-limits-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function* noStdin(): AsyncIterable<Buffer | string> {
  // These commands read no input.
}

const LIMITS = { minScore: 0.5, minImprovement: 0.1 };

const KINDS = [
  { name: "agent", flag: "--optimization-result", kind: "optimization_run", owner: "Agent" },
  {
    name: "workflow",
    flag: "--workflow-optimization-result",
    kind: "workflow_optimization_run",
    owner: "Workflow",
  },
] as const;

type Kind = (typeof KINDS)[number];

async function evidenceFor(kind: Kind, fields: Record<string, unknown>) {
  const spec = path.join(dir, "omega.agent.json");
  const file = path.join(dir, "optimizer.json");
  await writeFile(spec, JSON.stringify({ id: "a", name: "A", model: "echo", instructions: "x" }));
  await writeFile(
    file,
    JSON.stringify({
      id: "opt",
      accepted: true,
      selectedCandidateId: "v1",
      [`selected${kind.owner}Id`]: "target",
      baselineCandidateId: "v0",
      [`baseline${kind.owner}Id`]: "target",
      selectedScore: 0.9,
      baselineScore: 0.4,
      ...fields,
    }),
  );
  const chunks: string[] = [];
  await releaseCommand(
    [
      "create",
      "--allow-unverified-evidence",
      "--spec",
      spec,
      "--store",
      path.join(dir, "releases.json"),
      kind.flag,
      file,
      "--json",
    ],
    { stdout: { write: (chunk: string) => void chunks.push(chunk) }, stdin: noStdin() },
  );
  const { release } = JSON.parse(chunks.join("")) as {
    release: { evidence: { kind: string; score?: number; metadata?: Record<string, unknown> }[] };
  };
  const evidence = release.evidence.filter((item) => item.kind === kind.kind);
  expect(evidence).toHaveLength(1);
  return evidence[0]!;
}

describe.each(KINDS)("release create with a short-form $name optimizer file", (kind) => {
  it("records the verdict when the file holds both limits and both scores", async () => {
    const evidence = await evidenceFor(kind, { constraints: LIMITS });
    expect(evidence.metadata?.candidateVerdict).toEqual({
      candidateId: "v1",
      score: 0.9,
      bar: 0.5,
      barLabel: "baseline + minImprovement",
      baseline: { id: "v0", score: 0.4 },
      delta: 0.5,
      won: true,
    });
  });

  it("records the verdict when the limits are 0 because the file says so", async () => {
    const evidence = await evidenceFor(kind, { constraints: { minScore: 0, minImprovement: 0 } });
    expect(evidence.metadata?.candidateVerdict).toMatchObject({ bar: 0.4, won: true });
  });

  it("takes the scores from the candidate list when the file has them only there", async () => {
    const evidence = await evidenceFor(kind, {
      constraints: LIMITS,
      selectedScore: undefined,
      baselineScore: undefined,
      candidates: [
        { id: "v0", score: 0.4, passed: true },
        { id: "v1", score: 0.9, passed: true },
      ],
    });
    expect(evidence.metadata?.candidateVerdict).toMatchObject({ score: 0.9, bar: 0.5 });
  });

  it.each([
    ["no constraints", { constraints: undefined }],
    ["constraints null", { constraints: null }],
    ["empty constraints", { constraints: {} }],
    ["only minScore", { constraints: { minScore: 0.5 } }],
    ["only minImprovement", { constraints: { minImprovement: 0.1 } }],
    ["limits written as text", { constraints: { minScore: "0.5", minImprovement: "0.1" } }],
    ["no candidate score", { constraints: LIMITS, selectedScore: undefined }],
    ["no baseline score", { constraints: LIMITS, baselineScore: undefined }],
  ])("records the run without a verdict: %s", async (_name, fields) => {
    const evidence = await evidenceFor(kind, fields);
    expect(evidence.metadata ?? {}).not.toHaveProperty("candidateVerdict");
    expect(evidence.score).toBe("selectedScore" in fields ? 0 : 0.9);
  });
});
