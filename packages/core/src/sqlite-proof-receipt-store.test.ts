import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteOmegaProofReceiptStore, type OmegaProofReceipt } from "./index.js";

const visualReceipt: OmegaProofReceipt = {
  protocol: "omega-builder-visual-proof/v0",
  status: "passed",
  generatedAt: "2026-06-05T00:00:00.000Z",
  surface: "builder-command-brief",
  command: {
    package: "@omega/builder",
    script: "proof:command-brief"
  },
  checks: [{
    id: "desktop-command-continuity",
    status: "passed",
    assertions: ["saved command brief rendered"]
  }]
};

const evidenceReceipt: OmegaProofReceipt = {
  protocol: "omega-evidence-proof/v0",
  status: "failed",
  generatedAt: "2026-06-05T00:01:00.000Z",
  surface: "portable-common-layer",
  subject: {
    kind: "portable_trace_equality",
    id: "trace-equality-warning"
  },
  checks: [{
    id: "transport_family_coverage",
    status: "failed",
    assertions: ["Only one transport family covered in this smoke."]
  }]
};

async function tempDbPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-proof-receipts-"));
  return path.join(dir, "proof-receipts.db");
}

describe("SqliteOmegaProofReceiptStore", () => {
  const opened: SqliteOmegaProofReceiptStore[] = [];
  const track = (store: SqliteOmegaProofReceiptStore) => {
    opened.push(store);
    return store;
  };

  afterEach(() => {
    while (opened.length > 0) {
      try {
        opened.pop()?.close();
      } catch {
        // already closed by the test
      }
    }
  });

  it("saves, gets, filters, and deduplicates proof receipt records", async () => {
    const store = track(await SqliteOmegaProofReceiptStore.open(await tempDbPath()));
    const visual = await store.save({
      receipt: visualReceipt,
      id: "visual-proof",
      source: "builder",
      tags: ["command-brief"],
      createdAt: "2026-06-05T00:00:10.000Z"
    });
    const warning = await store.save({
      receipt: evidenceReceipt,
      id: "pcl-warning",
      source: "release",
      tags: ["portable", "pcl"],
      createdAt: "2026-06-05T00:00:20.000Z"
    });

    await expect(store.get("visual-proof")).resolves.toMatchObject({
      id: "visual-proof",
      protocol: "omega-builder-visual-proof/v0",
      passed: true,
      source: "builder"
    });
    await expect(store.save({
      receipt: visualReceipt,
      id: "visual-proof",
      source: "builder",
      tags: ["command-brief"],
      createdAt: "2026-06-05T00:00:10.000Z"
    })).resolves.toEqual(visual);
    await expect(store.save({
      receipt: { ...visualReceipt, surface: "other-surface" },
      id: "visual-proof"
    })).rejects.toThrow("identity conflict");

    expect((await store.list()).map((item) => item.id)).toEqual(["visual-proof", "pcl-warning"]);
    expect((await store.list({ status: "failed" })).map((item) => item.id)).toEqual([warning.id]);
    expect((await store.list({ passed: true })).map((item) => item.id)).toEqual([visual.id]);
    expect((await store.list({ source: "release", tags: ["portable", "pcl"] })).map((item) => item.id)).toEqual([warning.id]);
    expect((await store.list({ surface: "builder-command-brief", limit: 1 })).map((item) => item.id)).toEqual([visual.id]);
  });

  it("survives a simulated restart on the same database file", async () => {
    const dbPath = await tempDbPath();
    const writer = track(await SqliteOmegaProofReceiptStore.open(dbPath));
    await writer.save({
      receipt: visualReceipt,
      id: "visual-proof",
      source: "builder",
      tags: ["command-brief"],
      createdAt: "2026-06-05T00:00:10.000Z"
    });
    writer.close();
    opened.pop();

    const reader = track(await SqliteOmegaProofReceiptStore.open(dbPath));
    await expect(reader.get("visual-proof")).resolves.toMatchObject({
      id: "visual-proof",
      surface: "builder-command-brief",
      passed: true
    });
    await expect(reader.list({ tag: "command-brief" })).resolves.toHaveLength(1);
  });
});
