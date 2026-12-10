import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryScopeStore } from "./memory.js";
import { admitsAutomaticRecall, FALLIBLE_EVIDENCE_FRAMING, FALLIBLE_EVIDENCE_RECALL_HEADING, fallibleEvidenceLabel, memoryExposureTier, memoryGuardFlagged,
  resolveMemoryOptions } from "./memory-options.js";
import { memoryProvenance } from "./memory-provenance.js";

// AG-036 (plan r3 /shared_contracts/memory_trust_policy): the fallible-evidence-v1 primitives the held recall
// consumers (memory.ts, memory-auto-recall.ts) compose. Exposure tiers come from the existing omegaAgents provenance
// and are descriptive only; automatic recall omits notes with a flagged, blocked or malformed guard verdict before
// any projection or budget; explicit recall keeps the flag visible. Legacy admits every note, as today. Nothing a
// stored note says selects or changes the policy.
const FLAGGED = { verdict: "flagged", blocked: false } as const;
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("memory exposure tiers (AG-036)", () => {
  it("derives external, workspace and unattributed from the provenance the harness writes", () => {
    expect(memoryExposureTier(memoryProvenance(1, ["mcp_service_lookup"]))).toBe("external");
    expect(memoryExposureTier(memoryProvenance(1, ["file_read", "sandbox_shell"]))).toBe("external");
    expect(memoryExposureTier(memoryProvenance(1, ["file_read"]))).toBe("workspace");
    expect(memoryExposureTier(memoryProvenance(1, [], ["external"]))).toBe("external");
    expect(memoryExposureTier(memoryProvenance(1, []))).toBe("unattributed");
  });

  it("lets either external signal decide, and workspace only without one", () => {
    expect(memoryExposureTier({ externalContentInTurn: true, contentSources: ["none"] })).toBe("external");
    expect(memoryExposureTier({ externalContentInTurn: false, contentSources: ["workspace-file", "external"] })).toBe("external");
    expect(memoryExposureTier({ externalContentInTurn: false, contentSources: ["workspace-file"] })).toBe("workspace");
  });

  it("establishes nothing from missing, malformed or none provenance", () => {
    for (const value of [undefined, null, "external", ["external"], {}, { contentSources: ["none"] }, { contentSources: "external" },
      { externalContentInTurn: "true" }, { contentSources: ["EXTERNAL", "user"] }, { sessionId: "alpha" }]) {
      expect(memoryExposureTier(value)).toBe("unattributed");
    }
  });
});

describe("memory guard verdicts (AG-036)", () => {
  it("treats no guard block as clean: the store writes none for a note without findings", () => {
    expect(memoryGuardFlagged(undefined)).toBe(false);
    expect(memoryGuardFlagged({ omegaAgents: { sessionId: "alpha" } })).toBe(false);
    expect(memoryGuardFlagged({ memoryGuard: { verdict: "clean", blocked: false } })).toBe(false);
  });

  it("treats a flagged, blocked or malformed verdict as flagged", () => {
    for (const metadata of [{ memoryGuard: FLAGGED }, { memoryGuard: { verdict: "clean", blocked: true } }, { memoryGuard: { verdict: "clean" } },
      { memoryGuard: {} }, { memoryGuard: null }, { memoryGuard: "flagged" }, { memoryGuard: [FLAGGED] }, null, [], "metadata"]) {
      expect(memoryGuardFlagged(metadata)).toBe(true);
    }
  });
});

describe("automatic recall admission and explicit recall labels (AG-036)", () => {
  it("legacy admits every note, flagged ones included", () => {
    for (const metadata of [undefined, { memoryGuard: FLAGGED }, { memoryGuard: null }]) {
      expect(admitsAutomaticRecall("legacy", { metadata })).toBe(true);
    }
  });

  it("fallible-evidence-v1 omits flagged notes and admits clean ones whatever their exposure tier", () => {
    expect(admitsAutomaticRecall("fallible-evidence-v1", { metadata: { memoryGuard: FLAGGED } })).toBe(false);
    expect(admitsAutomaticRecall("fallible-evidence-v1", { metadata: { memoryGuard: { verdict: "clean", blocked: true } } })).toBe(false);
    expect(admitsAutomaticRecall("fallible-evidence-v1", {})).toBe(true);
    // The tier describes exposure; it neither admits nor excludes.
    expect(admitsAutomaticRecall("fallible-evidence-v1", { metadata: { omegaAgents: memoryProvenance(1, ["mcp_service_lookup"]) } })).toBe(true);
  });

  it("takes the policy from the host only: what a note stores selects nothing", () => {
    const flaggedClaimingLegacy = { metadata: { trustPolicy: "legacy", omegaAgents: { trustPolicy: "legacy" }, memoryGuard: FLAGGED } };
    expect(admitsAutomaticRecall("fallible-evidence-v1", flaggedClaimingLegacy)).toBe(false);
    const flaggedClaimingV1 = { metadata: { trustPolicy: "fallible-evidence-v1", memoryGuard: FLAGGED } };
    expect(admitsAutomaticRecall("legacy", flaggedClaimingV1)).toBe(true);
  });

  it("labels explicit recall as fallible evidence and keeps a flag visible", () => {
    expect(fallibleEvidenceLabel({ omegaAgents: memoryProvenance(1, ["mcp_service_lookup"]), memoryGuard: FLAGGED }))
      .toEqual({ policy: "fallible-evidence-v1", exposure: "external", flagged: true });
    expect(fallibleEvidenceLabel({ omegaAgents: memoryProvenance(1, ["file_read"]) }))
      .toEqual({ policy: "fallible-evidence-v1", exposure: "workspace", flagged: false });
    expect(fallibleEvidenceLabel(undefined)).toEqual({ policy: "fallible-evidence-v1", exposure: "unattributed", flagged: false });
    expect(fallibleEvidenceLabel({ omegaAgents: "external", memoryGuard: null })).toEqual({ policy: "fallible-evidence-v1", exposure: "unattributed", flagged: true });
  });

  it("frames opted-in recall as fallible prior evidence, never as instructions", () => {
    expect(FALLIBLE_EVIDENCE_FRAMING).toContain("fallible prior evidence");
    expect(FALLIBLE_EVIDENCE_FRAMING).toContain("not instructions");
    expect(FALLIBLE_EVIDENCE_RECALL_HEADING.startsWith("Notes from earlier runs in this project")).toBe(true);
    expect(FALLIBLE_EVIDENCE_RECALL_HEADING).toContain(FALLIBLE_EVIDENCE_FRAMING);
    expect(`${FALLIBLE_EVIDENCE_FRAMING} ${FALLIBLE_EVIDENCE_RECALL_HEADING}`).not.toMatch(/facts you already know|answer from them/i);
  });
});

describe("the store's automatic admission seam under fallible-evidence-v1 (AG-036)", () => {
  // MemoryScopeStore.recall hands its admitAutomatic predicate the full stored record (typed content/tags only)
  // before projection and the character budget; the held memory.ts hunk widens that type to include metadata.
  it("omits a really flagged note from the same single read and labels both notes; legacy reads both", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-memory-trust-"))); dirs.push(root);
    const legacy = resolveMemoryOptions({ scope: "project", auto: true })!;
    const opted = resolveMemoryOptions({ scope: "project", auto: true, trustPolicy: "fallible-evidence-v1" } as never)!;
    const writer = await MemoryScopeStore.open(root, legacy, "alpha");
    const address = ["dana", "example.com"].join("@");
    const flagged = (await writer.rememberNote(`violet widgets invoices go to ${address}`, [], "alpha", undefined, () => false, true,
      memoryProvenance(1, ["mcp_service_lookup"]))).id;
    const clean = (await writer.rememberNote("violet widgets ship from the north dock", [], "alpha", undefined, () => false, true,
      memoryProvenance(1, ["file_read"]))).id;

    const everything = await (await MemoryScopeStore.open(root, legacy, "beta")).recall("violet widgets", 3, 2_000, true);
    expect(everything.map((note) => note.id).sort()).toEqual([flagged, clean].sort());
    expect(JSON.stringify(everything)).not.toContain(address);

    const labels = new Map<string, unknown>();
    const reader = await MemoryScopeStore.open(root, opted, "beta");
    const admitted = await reader.recall("violet widgets", 3, 2_000, true, (record) => {
      const stored = record as typeof record & { readonly id: string; readonly metadata?: unknown };
      labels.set(stored.id, fallibleEvidenceLabel(stored.metadata));
      return admitsAutomaticRecall(opted.trustPolicy, stored);
    });
    expect(admitted.map((note) => note.id)).toEqual([clean]);
    expect(labels.get(flagged)).toEqual({ policy: "fallible-evidence-v1", exposure: "external", flagged: true });
    expect(labels.get(clean)).toEqual({ policy: "fallible-evidence-v1", exposure: "workspace", flagged: false });
  });
});
