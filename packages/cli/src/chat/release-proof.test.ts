import { describe, expect, it } from "vitest";
import path from "node:path";
import { buildProofPack } from "@omega/core";
import {
  RELEASE_TASK_CATEGORY,
  buildReleaseProofPack,
  extractAcceptanceGates,
  formatReleaseProofBlock,
  formatReleaseProofUpdateLine,
  loadReleaseProofPack,
  readReleaseMeta,
  releaseProofCandidatePaths,
  releaseVersionMatches,
  verifyReleaseProofPack,
  type AcceptanceGate,
  type BuildReleaseProofPackInput
} from "./release-proof.js";

const GATES: readonly AcceptanceGate[] = [
  { id: "typecheck", title: "TypeScript typecheck", status: "passed", detail: "0 errors", command: "pnpm --filter @omega/cli typecheck" },
  { id: "unit", title: "Unit tests", status: "passed", detail: "1284 passing", command: "vitest run" },
  { id: "bundle", title: "Bundle builds", status: "passed", detail: "dist-bundle/ produced" }
];

const FIXED_NOW = () => "2026-07-05T00:00:00.000Z";

function fixtureInput(overrides: Partial<BuildReleaseProofPackInput> = {}): BuildReleaseProofPackInput {
  return {
    version: "0.1.0",
    date: "2026-07-05",
    summary: "First customer release.",
    gates: GATES,
    changelog: "### Added\n- Standalone artifact.\n",
    priorVersion: "0.0.1",
    commit: "abc1234",
    now: FIXED_NOW,
    ...overrides
  };
}

/** A serialized fixture pack: build → to JSON → parse, the exact round-trip a shipped pack takes. */
function fixturePackJson(overrides: Partial<BuildReleaseProofPackInput> = {}): unknown {
  return JSON.parse(JSON.stringify(buildReleaseProofPack(fixtureInput(overrides))));
}

describe("buildReleaseProofPack", () => {
  it("stamps the proof-pack protocol, release category, and version as task id", () => {
    const pack = buildReleaseProofPack(fixtureInput());
    expect(pack.protocol).toBe("omega-proof-pack/v1");
    expect(pack.task.id).toBe("0.1.0");
    expect(pack.task.category).toBe(RELEASE_TASK_CATEGORY);
    expect(pack.integrity.algorithm).toBe("sha256");
    expect(pack.integrity.hash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("is deterministic given a fixed clock (a fixture pack has a stable seal)", () => {
    expect(buildReleaseProofPack(fixtureInput()).integrity.hash).toBe(buildReleaseProofPack(fixtureInput()).integrity.hash);
  });

  it("embeds the changelog markdown as an artifact", () => {
    const pack = buildReleaseProofPack(fixtureInput());
    const artifact = pack.artifacts.find((a) => a.name === "CHANGELOG-0.1.0.md");
    expect(artifact).toBeDefined();
    expect(artifact?.storage.embedded).toBe(true);
  });

  it("rejects an empty version", () => {
    expect(() => buildReleaseProofPack(fixtureInput({ version: "  " }))).toThrow();
  });
});

describe("verifyReleaseProofPack (offline, against a serialized fixture pack)", () => {
  it("verifies a well-formed pack: crypto ok + all gates passed", () => {
    const v = verifyReleaseProofPack(fixturePackJson());
    expect(v.ok).toBe(true);
    expect(v.pack.ok).toBe(true);
    expect(v.version).toBe("0.1.0");
    expect(v.sealHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(v.gatesTotal).toBe(3);
    expect(v.gatesPassed).toBe(3);
    expect(v.allGatesPassed).toBe(true);
    expect(v.violations).toEqual([]);
  });

  it("detects a tampered gate detail as an integrity mismatch (ok=false, never thrown)", () => {
    const pack = fixturePackJson() as { receipts: { groundTruth: Array<Record<string, unknown>> } };
    const gate = pack.receipts.groundTruth.find((r) => r.kind === "acceptance-gate")!;
    gate.detail = "999 errors"; // flip the evidence after the seal
    const v = verifyReleaseProofPack(pack);
    expect(v.ok).toBe(false);
    expect(v.pack.violations.some((x) => x.code === "integrity_mismatch")).toBe(true);
    expect(v.violations.some((x) => x.includes("integrity_mismatch"))).toBe(true);
  });

  it("keeps a FAILED gate honest: crypto verifies but allGatesPassed is false", () => {
    const v = verifyReleaseProofPack(
      fixturePackJson({
        gates: [GATES[0]!, { id: "lint", title: "Lint", status: "failed", detail: "2 errors" }]
      })
    );
    expect(v.ok).toBe(true); // the pack itself is valid — it truthfully records the failure
    expect(v.gatesTotal).toBe(2);
    expect(v.gatesPassed).toBe(1);
    expect(v.allGatesPassed).toBe(false);
  });

  it("a non-proof-pack object is reported, not thrown", () => {
    const v = verifyReleaseProofPack({ hello: "world" });
    expect(v.ok).toBe(false);
    expect(v.violations.length).toBeGreaterThan(0);
    expect(v.gates).toEqual([]);
  });

  it("a valid proof pack that is NOT a release pack is flagged structurally (crypto still ok)", () => {
    const taskPack = JSON.parse(JSON.stringify(buildProofPack({ task: { id: "t1", category: "task" }, answer: "done", now: FIXED_NOW })));
    const v = verifyReleaseProofPack(taskPack);
    expect(v.pack.ok).toBe(true); // sealed correctly
    expect(v.ok).toBe(false); // but not a release pack + carries no gates
    expect(v.violations.some((x) => x.includes("not a release proof pack"))).toBe(true);
    expect(v.violations.some((x) => x.includes("no acceptance-gate receipts"))).toBe(true);
  });
});

describe("extractAcceptanceGates / readReleaseMeta", () => {
  it("extracts every gate receipt with its fields", () => {
    const gates = extractAcceptanceGates(fixturePackJson());
    expect(gates.map((g) => g.id)).toEqual(["typecheck", "unit", "bundle"]);
    expect(gates[0]).toEqual(GATES[0]);
  });
  it("reads the release-metadata receipt (version + rollback target)", () => {
    expect(readReleaseMeta(fixturePackJson())).toEqual({ version: "0.1.0", date: "2026-07-05", priorVersion: "0.0.1", commit: "abc1234" });
  });
  it("returns undefined meta when absent", () => {
    expect(readReleaseMeta({ receipts: { groundTruth: [] } })).toBeUndefined();
  });
});

describe("loadReleaseProofPack + candidate paths", () => {
  it("walks up from the entry script for release-proof.json", () => {
    const candidates = releaseProofCandidatePaths("/install/omega.mjs");
    expect(candidates[0]).toBe(path.normalize("/install/release-proof.json"));
    expect(releaseProofCandidatePaths(undefined)).toEqual([]);
  });
  it("loads and parses a shipped pack through the read seam", () => {
    const raw = JSON.stringify(buildReleaseProofPack(fixtureInput()));
    const loaded = loadReleaseProofPack({
      entryPath: "/install/omega.mjs",
      readFile: (file) => (file === path.normalize("/install/release-proof.json") ? raw : undefined)
    });
    expect(loaded?.path).toBe(path.normalize("/install/release-proof.json"));
    expect(verifyReleaseProofPack(loaded?.bundle).ok).toBe(true);
  });
  it("a corrupt pack reads as absent, never a crash", () => {
    expect(loadReleaseProofPack({ entryPath: "/x/omega.mjs", readFile: () => "{not json" })).toBeUndefined();
  });
  it("undefined when nothing ships", () => {
    expect(loadReleaseProofPack({ entryPath: "/x/omega.mjs", readFile: () => undefined })).toBeUndefined();
  });
});

describe("releaseVersionMatches", () => {
  it("matches ignoring v/brackets/case/space; empty never matches", () => {
    expect(releaseVersionMatches("0.1.0", "v0.1.0")).toBe(true);
    expect(releaseVersionMatches("[0.1.0]", " 0.1.0 ")).toBe(true);
    expect(releaseVersionMatches("Unreleased", "unreleased")).toBe(true);
    expect(releaseVersionMatches("0.1.0", "0.2.0")).toBe(false);
    expect(releaseVersionMatches(undefined, "0.1.0")).toBe(false);
    expect(releaseVersionMatches("", "")).toBe(false);
  });
});

describe("formatReleaseProofBlock", () => {
  it("renders a verified header + a ✓ per passed gate", () => {
    const out = formatReleaseProofBlock(verifyReleaseProofPack(fixturePackJson()));
    expect(out).toContain("release proof — omega-proof-pack/v1 · verified ✓");
    expect(out).toContain("3/3 acceptance gates passed");
    expect(out).toContain("✓ TypeScript typecheck — 0 errors");
    expect(out).not.toContain("FAILED");
  });
  it("marks a failed gate and the (n FAILED) count", () => {
    const out = formatReleaseProofBlock(
      verifyReleaseProofPack(fixturePackJson({ gates: [GATES[0]!, { id: "lint", title: "Lint", status: "failed", detail: "2 errors" }] }))
    );
    expect(out).toContain("1/2 gates passed (1 FAILED)");
    expect(out).toContain("✗ Lint — 2 errors");
  });
  it("surfaces an offline-verification failure instead of gates", () => {
    const pack = fixturePackJson() as { integrity: { hash: string } };
    pack.integrity.hash = "0".repeat(64); // break the seal
    const out = formatReleaseProofBlock(verifyReleaseProofPack(pack));
    expect(out).toContain("FAILED offline verification");
    expect(out).not.toContain("acceptance gates passed");
  });
});

describe("formatReleaseProofUpdateLine", () => {
  it("undefined pack → no line (stay silent)", () => {
    expect(formatReleaseProofUpdateLine(undefined)).toBeUndefined();
  });
  it("verified pack → one-line verdict with version + sha", () => {
    const line = formatReleaseProofUpdateLine(verifyReleaseProofPack(fixturePackJson()));
    expect(line).toContain("✓ release proof — 0.1.0 · 3/3 gates · sha256");
    expect(line).toContain("(offline-verified)");
  });
  it("failed pack → a warning line", () => {
    const pack = fixturePackJson() as { integrity: { hash: string } };
    pack.integrity.hash = "0".repeat(64);
    expect(formatReleaseProofUpdateLine(verifyReleaseProofPack(pack))).toContain("FAILED offline verification");
  });
});
