import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileOmegaProofReceiptStore,
  InMemoryOmegaProofReceiptStore,
  createOmegaProofReceiptRecord,
  filterOmegaProofReceiptRecords,
  type OmegaProofReceipt,
  type OmegaVisualProofReceipt
} from "./index.js";

const receipt: OmegaVisualProofReceipt = {
  protocol: "omega-builder-visual-proof/v0",
  status: "passed",
  generatedAt: "2026-05-30T10:00:00.000Z",
  surface: "builder-command-brief",
  command: {
    package: "@omega/builder",
    script: "proof:command-brief",
    recommendedRootCommand: "pnpm proof:builder-command-brief"
  },
  screenshots: {
    desktop: ".omega/proofs/builder-command-brief/desktop-command-continuity.png"
  },
  checks: [{
    id: "desktop-command-continuity",
    status: "passed",
    viewport: "1440x980",
    assertions: ["saved command brief rendered", "no horizontal overflow"]
  }]
};

const evidenceReceipt: OmegaProofReceipt = {
  protocol: "omega-evidence-proof/v0",
  status: "passed",
  generatedAt: "2026-05-30T11:00:00.000Z",
  surface: "builder-route-policy",
  subject: {
    kind: "handoff_route_policy_completion",
    id: "route-policy-completion-reviewer",
    ref: "reviewer"
  },
  checks: [{
    id: "route-policy-envelope",
    status: "passed",
    assertions: ["route=reviewer", "afterIssues=0"]
  }],
  evidenceRefs: {
    routePolicyCompletion: ["route-policy-completion-reviewer"]
  }
};

describe("Omega proof receipt store", () => {
  it("creates queryable proof receipt records", () => {
    const record = createOmegaProofReceiptRecord({
      receipt,
      source: "builder",
      tags: ["command-brief"],
      createdAt: "2026-05-30T10:01:00.000Z"
    });

    expect(record).toMatchObject({
      protocol: "omega-builder-visual-proof/v0",
      status: "passed",
      passed: true,
      surface: "builder-command-brief",
      source: "builder",
      generatedAt: "2026-05-30T10:00:00.000Z",
      createdAt: "2026-05-30T10:01:00.000Z"
    });
    expect(record.id).toMatch(/^opr-/);
    expect(record.fingerprint).toHaveLength(64);
    expect(record.tags).toEqual(expect.arrayContaining([
      "proof-receipt",
      "omega-builder-visual-proof/v0",
      "builder-command-brief",
      "passed",
      "command-brief"
    ]));
  });

  it("deduplicates records by id and fingerprint in memory", async () => {
    const store = new InMemoryOmegaProofReceiptStore();
    const first = await store.save({ receipt, id: "receipt_builder", source: "builder" });
    const second = await store.save({ receipt, id: "receipt_builder", source: "builder" });

    expect(second).toEqual(first);
    await expect(store.save({
      receipt: { ...receipt, surface: "other-surface" },
      id: "receipt_builder",
      source: "builder"
    })).rejects.toThrow("identity conflict");
  });

  it("persists and reloads file-backed records", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-store-"));
    const storePath = path.join(tmp, "proof-receipts.json");
    try {
      const store = new FileOmegaProofReceiptStore(storePath);
      const record = await store.save({
        receipt,
        id: "receipt_builder",
        source: "builder",
        tags: ["command-brief"],
        createdAt: "2026-05-30T10:01:00.000Z"
      });
      expect(await store.get(record.id)).toMatchObject({ id: "receipt_builder", passed: true });

      const reloaded = new FileOmegaProofReceiptStore(storePath);
      expect(await reloaded.get("receipt_builder")).toMatchObject({
        id: "receipt_builder",
        surface: "builder-command-brief",
        passed: true
      });
      expect(await reloaded.list({ tag: "command-brief" })).toHaveLength(1);

      const payload = JSON.parse(await readFile(storePath, "utf8")) as { readonly version?: number; readonly records?: unknown[] };
      expect(payload.version).toBe(1);
      expect(payload.records).toHaveLength(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("stores generic evidence proof receipts in the same durable ledger", () => {
    const record = createOmegaProofReceiptRecord({
      receipt: evidenceReceipt,
      id: "route-policy-proof",
      source: "builder",
      tags: ["route-policy-completion"],
      createdAt: "2026-05-30T11:01:00.000Z"
    });

    expect(record).toMatchObject({
      id: "route-policy-proof",
      protocol: "omega-evidence-proof/v0",
      passed: true,
      surface: "builder-route-policy",
      source: "builder",
      summary: {
        checks: 1,
        summary: expect.stringContaining("subject=handoff_route_policy_completion:route-policy-completion-reviewer")
      }
    });
    expect(record.tags).toEqual(expect.arrayContaining([
      "omega-evidence-proof/v0",
      "builder-route-policy",
      "route-policy-completion"
    ]));
  });

  it("filters records by status, surface, source, tags, pass state, and limit", () => {
    const passed = createOmegaProofReceiptRecord({
      receipt,
      id: "passed",
      source: "builder",
      tags: ["command-brief"],
      createdAt: "2026-05-30T10:01:00.000Z"
    });
    const failed = createOmegaProofReceiptRecord({
      receipt: {
        ...receipt,
        status: "failed",
        checks: [{ ...receipt.checks[0]!, status: "failed" }]
      },
      id: "failed",
      source: "ci",
      tags: ["command-brief", "regression"],
      createdAt: "2026-05-30T10:02:00.000Z"
    });

    expect(filterOmegaProofReceiptRecords([passed, failed], { passed: true }).map((item) => item.id)).toEqual(["passed"]);
    expect(filterOmegaProofReceiptRecords([passed, failed], { status: "failed" }).map((item) => item.id)).toEqual(["failed"]);
    expect(filterOmegaProofReceiptRecords([passed, failed], { source: "ci" }).map((item) => item.id)).toEqual(["failed"]);
    expect(filterOmegaProofReceiptRecords([passed, failed], { surface: "builder-command-brief", tag: "command-brief", limit: 1 }).map((item) => item.id)).toEqual(["failed"]);
  });
});
