import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExperimentVariant, ExperimentVariantResult, VariantEvaluator } from "@omega/core";
import { experimentCommand } from "./experiment-command.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Capture stdout/stderr writes into strings. */
function cap() {
  let out = "";
  let errOut = "";
  return {
    io: {
      stdout: { write: (c: string) => { out += c; return true as const; } },
      stderr: { write: (c: string) => { errOut += c; return true as const; } },
    },
    get: () => out,
    getErr: () => errOut,
  };
}

/** Write content as JSON to a temp file and return the path. */
async function writeTmp(dir: string, name: string, content: unknown): Promise<string> {
  const p = path.join(dir, name);
  await writeFile(p, JSON.stringify(content), "utf8");
  return p;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Variants with scores declared in descriptor.score. */
const variantLow: ExperimentVariant = {
  id: "v-low",
  name: "low-scorer",
  descriptor: { score: 3, approach: "baseline-like" },
};

const variantHigh: ExperimentVariant = {
  id: "v-high",
  name: "high-scorer",
  descriptor: { score: 8, approach: "improved" },
};

const variantMid: ExperimentVariant = {
  id: "v-mid",
  name: "mid-scorer",
  descriptor: { score: 5, approach: "medium" },
};

const baselineVariant: ExperimentVariant = {
  id: "v-baseline",
  name: "current",
  descriptor: { score: 4, approach: "current-prod" },
};

/** Evaluator that scores equal to the variant's descriptor.score (mirrors built-in). */
const scoreFieldEvaluator: VariantEvaluator = (variant): ExperimentVariantResult => {
  const raw = variant.descriptor["score"];
  const score = typeof raw === "number" ? raw : 0;
  return { variant, score, passed: score > 0 };
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("omega experiment run CLI", () => {

  // ----- help / unknown subcommand -----

  it("help exits 0 and prints usage", async () => {
    const c = cap();
    const code = await experimentCommand(["help"], c.io);
    expect(code).toBe(0);
    expect(c.get()).toContain("omega experiment run");
  });

  it("unknown subcommand exits 1", async () => {
    const c = cap();
    // list/get/compare are remote verbs now; an unknown word still exits 1.
    const code = await experimentCommand(["bogus"], c.io);
    expect(code).toBe(1);
    expect(c.getErr()).toContain("Unknown experiment subcommand");
  });

  // ----- usage errors (exit 2) -----

  it("missing --goal exits 2", async () => {
    const c = cap();
    const code = await experimentCommand(["run", "--variants", "v.json"], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("--goal");
  });

  it("missing --variants exits 2", async () => {
    const c = cap();
    const code = await experimentCommand(["run", "--goal", "test goal"], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("--variants");
  });

  it("non-existent variants file exits 2", async () => {
    const c = cap();
    const code = await experimentCommand(["run", "--goal", "g", "--variants", "/no/such/file.json"], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("cannot read variants file");
  });

  it("bad JSON variants file exits 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    const p = path.join(dir, "bad.json");
    await writeFile(p, "{ not json", "utf8");
    const c = cap();
    const code = await experimentCommand(["run", "--goal", "g", "--variants", p], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("not valid JSON");
  });

  it("variants file with non-array JSON exits 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    const p = await writeTmp(dir, "obj.json", { id: "v1", descriptor: {} });
    const c = cap();
    const code = await experimentCommand(["run", "--goal", "g", "--variants", p], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("JSON array");
  });

  it("invalid --baseline-margin exits 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    const p = await writeTmp(dir, "v.json", [variantHigh]);
    const c = cap();
    const code = await experimentCommand(
      ["run", "--goal", "g", "--variants", p, "--baseline-margin", "not-a-number"],
      c.io
    );
    expect(code).toBe(2);
    expect(c.getErr()).toContain("--baseline-margin");
  });

  // ----- [CONTROL] empty variants → blocked, exit 1 -----

  it("[CONTROL] empty variants array → blocked, exit 1", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    const p = await writeTmp(dir, "empty.json", []);
    const c = cap();
    const code = await experimentCommand(["run", "--goal", "maximize recall", "--variants", p], c.io);
    expect(code).toBe(1);
    expect(c.get()).toContain("BLOCKED");
  });

  it("[CONTROL] empty variants with --json → blocked output, exit 1", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    const p = await writeTmp(dir, "empty.json", []);
    const c = cap();
    const code = await experimentCommand(["run", "--goal", "g", "--variants", p, "--json"], c.io);
    expect(code).toBe(1);
    const parsed = JSON.parse(c.get());
    expect(parsed.outcome.blockedReason).toBeTruthy();
    expect(parsed.summary.blocked).toBe(true);
  });

  // ----- [CONTROL] variants with scores → winner + retain proposal, exit 0 -----

  it("[CONTROL] variants with different scores → prints winner + retain proposal (applied:false), exit 0", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    const p = await writeTmp(dir, "variants.json", [variantLow, variantHigh, variantMid]);
    const c = cap();
    const code = await experimentCommand(
      ["run", "--goal", "maximize recall", "--variants", p],
      { ...c.io, evaluator: scoreFieldEvaluator }
    );
    expect(code).toBe(0);
    expect(c.get()).toContain("high-scorer");
    expect(c.get()).toContain("RETAIN PROPOSAL");
    expect(c.get()).toContain("applied: false");
    expect(c.get()).toContain("rollbackRef");
  });

  it("[CONTROL] winner does not beat baseline margin → no retain proposal printed, exit 0", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    // variantHigh scores 8, baselineVariant scores 4; margin=10 → no retain
    const vp = await writeTmp(dir, "variants.json", [variantLow, variantHigh]);
    const bp = await writeTmp(dir, "baseline.json", baselineVariant);
    const c = cap();
    const code = await experimentCommand(
      ["run", "--goal", "maximize recall", "--variants", vp, "--baseline", bp, "--baseline-margin", "10"],
      { ...c.io, evaluator: scoreFieldEvaluator }
    );
    expect(code).toBe(0);
    expect(c.get()).not.toContain("RETAIN PROPOSAL");
    expect(c.get()).toContain("no retain proposal");
  });

  it("[CONTROL] winner beats baseline by default margin 0 → retain proposal emitted, exit 0", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    const vp = await writeTmp(dir, "variants.json", [variantLow, variantHigh]);
    const bp = await writeTmp(dir, "baseline.json", baselineVariant);
    const c = cap();
    const code = await experimentCommand(
      ["run", "--goal", "maximize recall", "--variants", vp, "--baseline", bp],
      { ...c.io, evaluator: scoreFieldEvaluator }
    );
    expect(code).toBe(0);
    expect(c.get()).toContain("RETAIN PROPOSAL");
    expect(c.get()).toContain("applied: false");
    // rollbackRef is the baseline id
    expect(c.get()).toContain(baselineVariant.id);
  });

  // ----- --json output structure -----

  it("--json emits structured outcome + summary on success", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    const p = await writeTmp(dir, "variants.json", [variantLow, variantHigh]);
    const c = cap();
    const code = await experimentCommand(
      ["run", "--goal", "maximize recall", "--variants", p, "--json"],
      { ...c.io, evaluator: scoreFieldEvaluator }
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(c.get());
    expect(parsed.outcome.winner.id).toBe("v-high");
    expect(parsed.outcome.retainProposal.applied).toBe(false);
    expect(parsed.summary.retained).toBe(true);
    expect(parsed.summary.blocked).toBe(false);
  });

  // ----- non-existent baseline file exits 2 -----

  it("non-existent baseline file exits 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    const vp = await writeTmp(dir, "variants.json", [variantHigh]);
    const c = cap();
    const code = await experimentCommand(
      ["run", "--goal", "g", "--variants", vp, "--baseline", "/no/such/baseline.json"],
      c.io
    );
    expect(code).toBe(2);
    expect(c.getErr()).toContain("cannot read baseline file");
  });

  // ----- deterministic built-in evaluator (no injected evaluator) -----

  it("built-in score-field evaluator works without injected evaluator", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-cli-"));
    // Variants that rely on the built-in descriptor.score reader
    const p = await writeTmp(dir, "variants.json", [
      { id: "a", name: "alpha", descriptor: { score: 2 } },
      { id: "b", name: "beta", descriptor: { score: 7 } },
    ]);
    const c = cap();
    const code = await experimentCommand(["run", "--goal", "pick best", "--variants", p], c.io);
    expect(code).toBe(0);
    expect(c.get()).toContain("beta");
    expect(c.get()).toContain("RETAIN PROPOSAL");
  });

  it("help states local run target vs remote Omega server and fagi experiments", async () => {
    const c = cap();
    const code = await experimentCommand(["--help"], c.io);
    expect(code).toBe(0);
    expect(c.get()).toContain("Target service: `omega experiment run` executes locally");
    expect(c.get()).toContain("target an Omega server");
    expect(c.get()).toContain("fagi experiments");
    expect(c.get()).toContain("FI_API_KEY");
  });
});
