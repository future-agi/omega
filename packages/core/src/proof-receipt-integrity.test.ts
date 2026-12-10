// Known issue #80, "Evidence files are trusted as given": a proof receipt carries a sha256 digest of its own
// canonical JSON, written where the receipt is created, and the summary every command reads says whether
// that digest holds. A receipt edited after it was written stops passing; a receipt with no digest (written
// by hand, or before digests) stays readable but is labelled `unverified`, never a bare pass. A proof store
// refuses to save an edited receipt, and a saved receipt still verifies when it is read back.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  createOmegaEvidenceProofReceipt,
  createOmegaProofReceiptRecord,
  createOmegaVisualProofReceipt,
  FileOmegaProofReceiptStore,
  InMemoryOmegaProofReceiptStore,
  omegaProofReceiptSchema,
  SqliteOmegaProofReceiptStore,
  summarizeOmegaProofReceiptStatus,
  verifyOmegaEvidenceIntegrity,
  withOmegaEvidenceIntegrity
} from "./index.js";

function contentDigest(value: unknown): string {
  const plain = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  delete plain.integrity;
  return createHash("sha256").update(canonicalJson(plain)).digest("hex");
}

function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function evidenceReceipt() {
  return createOmegaEvidenceProofReceipt({
    surface: "support-bot-release-gate",
    subject: { kind: "agent", id: "support-bot", ref: "2.1.0" },
    generatedAt: "2026-09-25T09:00:00.000Z",
    checks: [
      { id: "eval-suite", status: "passed", assertions: ["omega eval: 12/12 cases passed"] },
      { id: "latency-p95", status: "failed", assertions: ["p95 latency 3100 ms, budget 2000 ms"] }
    ],
    evidenceRefs: { eval: ["eval-results.json"] },
    metrics: { latencyP95Ms: 3100 }
  });
}

describe("proof receipt integrity digest (known issue #80)", () => {
  it("records a sha256 digest of the receipt's canonical JSON when an evidence receipt is created", () => {
    const receipt = evidenceReceipt() as unknown as Record<string, unknown>;
    expect(receipt.integrity).toEqual({ algorithm: "sha256", digest: contentDigest(receipt) });
    expect((receipt.integrity as { digest: string }).digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records the digest on a visual receipt too", () => {
    const receipt = createOmegaVisualProofReceipt({
      generatedAt: "2026-05-30T09:05:00.000Z",
      surface: "builder-command-brief",
      checks: [{ id: "desktop", status: "passed", assertions: ["rendered"] }]
    }) as unknown as Record<string, unknown>;
    expect(receipt.integrity).toEqual({ algorithm: "sha256", digest: contentDigest(receipt) });
  });

  it("summarizes a receipt read back from its file as verified, with the summary line unchanged", () => {
    const receipt = roundTrip(evidenceReceipt());
    const summary = summarizeOmegaProofReceiptStatus(receipt) as unknown as Record<string, unknown>;
    expect(summary.integrity).toBe("verified");
    expect(summary.passed).toBe(false);
    expect(summary.summary).toBe(
      "omega-evidence-proof/v0 status=failed surface=support-bot-release-gate subject=agent:support-bot checks=2 failed=1"
    );
  });

  it("refuses a receipt whose content no longer matches its digest", () => {
    const tampered = roundTrip(evidenceReceipt()) as unknown as {
      status: string;
      checks: { status: string }[];
    };
    tampered.status = "passed";
    tampered.checks[1]!.status = "passed";
    const summary = summarizeOmegaProofReceiptStatus(tampered) as unknown as Record<string, unknown>;
    expect(summary.integrity).toBe("mismatch");
    expect(summary.passed).toBe(false);
  });

  it("refuses a receipt whose integrity field is malformed", () => {
    const receipt = roundTrip(evidenceReceipt()) as unknown as Record<string, unknown>;
    receipt.integrity = { algorithm: "md5", digest: "abc" };
    const summary = summarizeOmegaProofReceiptStatus(receipt) as unknown as Record<string, unknown>;
    expect(summary.integrity).toBe("mismatch");
    expect(summary.passed).toBe(false);
  });

  it("keeps a receipt with no digest readable but labels it unverified", () => {
    const legacy = roundTrip(evidenceReceipt()) as unknown as Record<string, unknown>;
    delete legacy.integrity;
    legacy.status = "passed";
    (legacy.checks as { status: string }[])[1]!.status = "passed";
    const summary = summarizeOmegaProofReceiptStatus(legacy) as unknown as Record<string, unknown>;
    expect(summary.integrity).toBe("unverified");
    expect(summary.passed).toBe(true);
  });

  it("keeps the content-derived store id the same with or without the digest", () => {
    const receipt = roundTrip(evidenceReceipt()) as unknown as Record<string, unknown>;
    const legacy = { ...receipt };
    delete legacy.integrity;
    const withDigest = createOmegaProofReceiptRecord({ receipt: receipt as never, createdAt: "2026-09-25T09:00:00.000Z" });
    const withoutDigest = createOmegaProofReceiptRecord({ receipt: legacy as never, createdAt: "2026-09-25T09:00:00.000Z" });
    expect(withDigest.id).toBe(withoutDigest.id);
    expect(withDigest.fingerprint).toBe(withoutDigest.fingerprint);
  });

  it("declares the digest in the published proof receipt schema", () => {
    const defs = omegaProofReceiptSchema.$defs as unknown as Record<string, { properties: Record<string, unknown> }>;
    for (const name of ["VisualProofReceipt", "EvidenceProofReceipt"]) {
      expect(defs[name]!.properties.integrity).toMatchObject({
        type: "object",
        required: ["algorithm", "digest"],
        properties: { algorithm: { const: "sha256" } }
      });
    }
  });

  it("reads a digest written in uppercase hex as a mismatch, as the schema allows lowercase only", () => {
    const receipt = roundTrip(evidenceReceipt()) as unknown as { integrity: { algorithm: string; digest: string } };
    receipt.integrity.digest = receipt.integrity.digest.toUpperCase();
    expect(verifyOmegaEvidenceIntegrity(receipt).state).toBe("mismatch");
    const summary = summarizeOmegaProofReceiptStatus(receipt) as unknown as Record<string, unknown>;
    expect(summary.integrity).toBe("mismatch");
  });
});

function editedReceipt(): Record<string, unknown> {
  const edited = roundTrip(evidenceReceipt()) as unknown as { status: string; checks: { status: string }[] };
  edited.status = "passed";
  edited.checks[1]!.status = "passed";
  return edited as unknown as Record<string, unknown>;
}

// A receipt written by hand or by another tool: evidenceRefs with spaces and repeats, and a top-level field the
// receipt contract does not name, which the store does not keep. Its digest covers exactly what was written.
function messyReceipt(): Record<string, unknown> {
  return roundTrip(withOmegaEvidenceIntegrity({
    protocol: "omega-evidence-proof/v0",
    status: "passed",
    generatedAt: "2026-09-25T09:00:00.000Z",
    surface: "support-bot-release-gate",
    subject: { kind: "agent", id: "support-bot" },
    checks: [{ id: "eval-suite", status: "passed", assertions: ["omega eval: 12/12 cases passed"] }],
    evidenceRefs: { " eval ": [" eval-results.json ", "eval-results.json", "eval-results.json"], trace: ["run.trace.json"] },
    notes: "copied from the CI job"
  }));
}

describe("proof receipt stores check the digest on save (known issue #80)", () => {
  it("refuses to save an edited receipt in memory", async () => {
    const store = new InMemoryOmegaProofReceiptStore();
    await expect(store.save({ receipt: editedReceipt() })).rejects.toThrow(/integrity/i);
    expect(await store.list()).toEqual([]);
  });

  it("refuses to save an edited receipt to a file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-proof-store-integrity-"));
    try {
      const store = new FileOmegaProofReceiptStore(path.join(dir, "proofs.json"));
      await expect(store.save({ receipt: editedReceipt() })).rejects.toThrow(/integrity/i);
      expect(await store.list()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("saves a receipt with no digest, and does not give it one", async () => {
    const legacy = roundTrip(evidenceReceipt()) as unknown as Record<string, unknown>;
    delete legacy.integrity;
    const record = await new InMemoryOmegaProofReceiptStore().save({ receipt: legacy });
    expect((record.receipt as unknown as Record<string, unknown>).integrity).toBeUndefined();
    expect(record.summary.integrity).toBe("unverified");
  });

  it("keeps a saved receipt verified after a round trip through a file, messy evidenceRefs included", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-proof-store-integrity-"));
    try {
      const receipt = messyReceipt();
      expect(verifyOmegaEvidenceIntegrity(receipt).state).toBe("verified");
      const filePath = path.join(dir, "proofs.json");
      const saved = await new FileOmegaProofReceiptStore(filePath).save({ receipt, createdAt: "2026-09-25T09:00:00.000Z" });
      const [read] = await new FileOmegaProofReceiptStore(filePath).list();
      expect(read!.id).toBe(saved.id);
      expect(verifyOmegaEvidenceIntegrity(read!.receipt).state).toBe("verified");
      expect(read!.summary.integrity).toBe("verified");
      expect(read!.summary.passed).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses to save an edited receipt to a SQLite store, and keeps a saved one verified", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-proof-store-integrity-"));
    try {
      const store = await SqliteOmegaProofReceiptStore.open(path.join(dir, "proofs.sqlite"));
      try {
        await expect(store.save({ receipt: editedReceipt() })).rejects.toThrow(/integrity/i);
        expect(await store.list()).toEqual([]);
        await store.save({ receipt: messyReceipt(), createdAt: "2026-09-25T09:00:00.000Z" });
        const [read] = await store.list();
        expect(verifyOmegaEvidenceIntegrity(read!.receipt).state).toBe("verified");
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
