// Known issue #80, "Evidence files are trusted as given": `omega proof validate` checks the receipt's sha256
// digest. A receipt edited after it was written is refused (exit 1, even without --require-passed); a receipt
// with no digest stays readable and is reported as unverified, in text and in --json, and --require-integrity
// fails it. `omega proof save` refuses to store an edited receipt.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createOmegaEvidenceProofReceipt } from "@omega/core";
import { proofCommand, type ProofCommandIo } from "./proof-command.js";

function receipt(latencyStatus: "passed" | "failed") {
  return createOmegaEvidenceProofReceipt({
    surface: "support-bot-release-gate",
    subject: { kind: "agent", id: "support-bot", ref: "2.1.0" },
    generatedAt: "2026-09-25T09:00:00.000Z",
    checks: [
      { id: "eval-suite", status: "passed", assertions: ["omega eval: 12/12 cases passed"] },
      { id: "latency-p95", status: latencyStatus, assertions: ["p95 latency against a 2000 ms budget"] }
    ]
  });
}

async function run(args: string[]): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const io: ProofCommandIo = { stdout: { write(chunk: string): void { chunks.push(chunk); } } };
  const code = await proofCommand(args, io);
  return { code, out: chunks.join("") };
}

async function withReceiptFile(value: unknown, body: (file: string) => Promise<void>): Promise<void> {
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-integrity-"));
  try {
    const file = path.join(tmp, "ci.receipt.json");
    await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await body(file);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

describe("omega proof validate checks the receipt digest (known issue #80)", () => {
  it("passes a receipt whose digest matches and reports it verified", async () => {
    await withReceiptFile(receipt("passed"), async (file) => {
      const result = await run(["validate", file, "--require-passed", "--json"]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ ok: true, summary: { passed: true, integrity: "verified" } });
    });
  });

  it("refuses a receipt edited after it was written, with or without --require-passed", async () => {
    const edited = JSON.parse(JSON.stringify(receipt("failed"))) as { status: string; checks: { status: string }[] };
    edited.status = "passed";
    edited.checks[1]!.status = "passed";
    await withReceiptFile(edited, async (file) => {
      const strict = await run(["validate", file, "--require-passed", "--json"]);
      expect(strict.code).toBe(1);
      expect(JSON.parse(strict.out)).toMatchObject({ ok: false, summary: { passed: false, integrity: "mismatch" } });

      const plain = await run(["validate", file]);
      expect(plain.code).toBe(1);
      expect(plain.out).toMatch(/integrity mismatch/i);
    });
  });

  it("refuses an edited receipt in omega proof summary too", async () => {
    const edited = JSON.parse(JSON.stringify(receipt("failed"))) as { checks: { status: string }[] };
    edited.checks[1]!.status = "passed";
    await withReceiptFile(edited, async (file) => {
      const result = await run(["summary", file, "--json"]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.out)).toMatchObject({ ok: false, summary: { integrity: "mismatch" } });
    });
  });

  it("reads a receipt with no digest but reports it unverified, never a bare pass", async () => {
    const legacy = JSON.parse(JSON.stringify(receipt("passed"))) as Record<string, unknown>;
    delete legacy.integrity;
    await withReceiptFile(legacy, async (file) => {
      const json = await run(["validate", file, "--require-passed", "--json"]);
      expect(json.code).toBe(0);
      expect(JSON.parse(json.out)).toMatchObject({ ok: true, summary: { passed: true, integrity: "unverified" } });

      const text = await run(["validate", file, "--require-passed"]);
      expect(text.code).toBe(0);
      expect(text.out).toMatch(/unverified/);
    });
  });

  it("fails a receipt with no digest under --require-integrity, in validate and summary", async () => {
    const legacy = JSON.parse(JSON.stringify(receipt("passed"))) as Record<string, unknown>;
    delete legacy.integrity;
    await withReceiptFile(legacy, async (file) => {
      const json = await run(["validate", file, "--require-integrity", "--json"]);
      expect(json.code).toBe(1);
      expect(JSON.parse(json.out)).toMatchObject({ ok: false, summary: { integrity: "unverified" } });

      const text = await run(["validate", file, "--require-integrity"]);
      expect(text.code).toBe(1);
      expect(text.out).toMatch(/--require-integrity/);

      const summary = await run(["summary", file, "--require-integrity", "--json"]);
      expect(summary.code).toBe(1);
      expect(JSON.parse(summary.out)).toMatchObject({ ok: false, summary: { integrity: "unverified" } });
    });
  });

  it("passes a verified receipt under --require-integrity", async () => {
    await withReceiptFile(receipt("passed"), async (file) => {
      expect((await run(["validate", file, "--require-integrity"])).code).toBe(0);
      expect((await run(["summary", file, "--require-integrity"])).code).toBe(0);
    });
  });
});

describe("omega proof save refuses an edited receipt (known issue #80)", () => {
  it("does not store a receipt whose digest no longer matches", async () => {
    const edited = JSON.parse(JSON.stringify(receipt("failed"))) as { status: string; checks: { status: string }[] };
    edited.status = "passed";
    edited.checks[1]!.status = "passed";
    await withReceiptFile(edited, async (file) => {
      const store = path.join(path.dirname(file), "proofs.json");
      await expect(run(["save", file, "--store", store, "--json"])).rejects.toThrow(/integrity/i);
      const list = await run(["list", "--store", store, "--json"]);
      expect(JSON.parse(list.out)).toMatchObject({ records: [] });
    });
  });

  it("stores a verified receipt that still verifies when read back", async () => {
    await withReceiptFile(receipt("passed"), async (file) => {
      const store = path.join(path.dirname(file), "proofs.json");
      expect((await run(["save", file, "--store", store])).code).toBe(0);
      const list = JSON.parse((await run(["list", "--store", store, "--json"])).out) as { records: { summary: { integrity?: string } }[] };
      expect(list.records).toHaveLength(1);
      expect(list.records[0]!.summary.integrity).toBe("verified");
    });
  });
});
