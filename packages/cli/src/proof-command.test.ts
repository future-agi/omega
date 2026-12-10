import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { proofCommand, type ProofCommandIo } from "./proof-command.js";

describe("proof CLI command", () => {
  it("prints every supported action for the bare family entry point without creating state", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-cli-discovery-"));
    const cwd = process.cwd();
    try {
      process.chdir(tmp);
      const chunks: string[] = [];
      const io: ProofCommandIo = {
        stdout: {
          write(chunk: string): void {
            chunks.push(chunk);
          }
        }
      };

      const code = await proofCommand([], io);
      const output = chunks.join("");

      expect(code).toBe(0);
      for (const action of ["validate", "summary", "save", "list", "get"]) {
        expect(output).toContain(`omega proof ${action} `);
      }
      expect(await readdir(tmp)).toEqual([]);
    } finally {
      process.chdir(cwd);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("validates a portable visual proof receipt", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-cli-"));
    try {
      const receiptPath = path.join(tmp, "proof-receipt.json");
      await writeReceipt(receiptPath, "passed");

      const result = await runProofCommand(["validate", receiptPath, "--json", "--require-passed"]);

      expect(result).toMatchObject({
        action: "proof.validate",
        receiptPath,
        validation: { ok: true, issues: [] },
        summary: {
          protocol: "omega-builder-visual-proof/v0",
          status: "passed",
          passed: true,
          checks: 1,
          failedChecks: 0
        },
        requirePassed: true,
        ok: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails --require-passed when the receipt is structurally valid but failed", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-cli-failed-"));
    try {
      const receiptPath = path.join(tmp, "proof-receipt.json");
      await writeReceipt(receiptPath, "failed");

      const result = await runProofCommand(["summary", receiptPath, "--json", "--require-passed"], 1);

      expect(result).toMatchObject({
        action: "proof.summary",
        summary: {
          status: "failed",
          passed: false,
          failedChecks: 1
        },
        requirePassed: true,
        ok: false
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  // W-003: --require-passed read only the declared status, so "passed" over a failed check exited 0.
  it("fails --require-passed when a receipt declares passed over a failed check", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-cli-declared-"));
    try {
      const receiptPath = path.join(tmp, "declared.receipt.json");
      await writeFile(receiptPath, `${JSON.stringify({
        protocol: "omega-evidence-proof/v0",
        status: "passed",
        generatedAt: "2026-09-24T10:00:00.000Z",
        surface: "support-bot-release-gate",
        subject: { kind: "agent", id: "support-bot" },
        checks: [{ id: "latency-p95", status: "failed", assertions: ["p95 latency 3100 ms against a 2000 ms budget"] }]
      }, null, 2)}\n`, "utf8");

      const validated = await runProofCommand(["validate", receiptPath, "--json", "--require-passed"], 1);
      expect(validated).toMatchObject({
        action: "proof.validate",
        validation: { ok: true, issues: [] },
        summary: { status: "passed", passed: false, failedChecks: 1 },
        requirePassed: true,
        ok: false
      });

      const summarized = await runProofCommand(["summary", receiptPath, "--json", "--require-passed"], 1);
      expect(summarized).toMatchObject({ action: "proof.summary", summary: { passed: false }, ok: false });

      const chunks: string[] = [];
      const code = await proofCommand(["validate", receiptPath, "--require-passed"], { stdout: { write: (chunk: string) => void chunks.push(chunk) } });
      expect(code).toBe(1);
      expect(chunks.join("")).toContain("Proof receipt did not satisfy --require-passed.");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("validates generic evidence proof receipts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-cli-evidence-"));
    try {
      const receiptPath = path.join(tmp, "route-policy-proof.json");
      await writeEvidenceReceipt(receiptPath);

      const result = await runProofCommand(["validate", receiptPath, "--json", "--require-passed"]);

      expect(result).toMatchObject({
        action: "proof.validate",
        validation: { ok: true, issues: [] },
        summary: {
          protocol: "omega-evidence-proof/v0",
          status: "passed",
          passed: true,
          checks: 1,
          summary: expect.stringContaining("subject=handoff_route_policy_completion:route-policy-completion-reviewer")
        },
        ok: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });


  it("reports concrete validation issues for invalid receipts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-cli-invalid-"));
    try {
      const receiptPath = path.join(tmp, "proof-receipt.json");
      await mkdir(path.dirname(receiptPath), { recursive: true });
      await writeFile(
        receiptPath,
        `${JSON.stringify({
          protocol: "omega-builder-visual-proof/v0",
          status: "done",
          generatedAt: "",
          surface: "builder-command-brief",
          checks: []
        }, null, 2)}\n`,
        "utf8"
      );

      const result = await runProofCommand(["validate", "--receipt", receiptPath, "--json"], 1);

      expect(result).toMatchObject({
        action: "proof.validate",
        validation: {
          ok: false
        },
        ok: false
      });
      expect(result.validation.issues.map((issue: { readonly path: string }) => issue.path)).toEqual([
        "$.status",
        "$.generatedAt",
        "$.checks"
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("saves, lists, and gets proof receipts from a durable ledger", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-cli-store-"));
    try {
      const receiptPath = path.join(tmp, "proof-receipt.json");
      const storePath = path.join(tmp, "proof-receipts.json");
      await writeReceipt(receiptPath, "passed");

      const saved = await runProofCommand([
        "save",
        receiptPath,
        "--store",
        storePath,
        "--id",
        "builder-command-brief",
        "--source",
        "builder",
        "--tag",
        "command-brief",
        "--json"
      ]);

      expect(saved).toMatchObject({
        action: "proof.save",
        store: storePath,
        record: {
          id: "builder-command-brief",
          passed: true,
          surface: "builder-command-brief",
          source: "builder",
          metadata: {
            receiptPath
          }
        }
      });

      const listed = await runProofCommand([
        "list",
        "--store",
        storePath,
        "--surface",
        "builder-command-brief",
        "--passed",
        "true",
        "--tag",
        "command-brief",
        "--json"
      ]);
      expect(listed).toMatchObject({
        action: "proof.list",
        store: storePath,
        records: [expect.objectContaining({ id: "builder-command-brief", passed: true })]
      });

      const got = await runProofCommand(["get", "builder-command-brief", "--store", storePath, "--json"]);
      expect(got).toMatchObject({
        action: "proof.get",
        found: true,
        record: {
          id: "builder-command-brief",
          summary: {
            checks: 1
          }
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("saves, lists, and gets proof receipts from a SQLite ledger", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-cli-sqlite-store-"));
    try {
      const receiptPath = path.join(tmp, "proof-receipt.json");
      const storePath = path.join(tmp, "proof-receipts.db");
      await writeReceipt(receiptPath, "passed");

      const saved = await runProofCommand([
        "save",
        receiptPath,
        "--store",
        storePath,
        "--id",
        "sqlite-builder-command-brief",
        "--source",
        "builder",
        "--tag",
        "command-brief",
        "--json"
      ]);

      expect(saved).toMatchObject({
        action: "proof.save",
        store: storePath,
        record: {
          id: "sqlite-builder-command-brief",
          passed: true,
          surface: "builder-command-brief",
          source: "builder"
        }
      });

      const listed = await runProofCommand([
        "list",
        "--store",
        storePath,
        "--source",
        "builder",
        "--tag",
        "command-brief",
        "--passed",
        "true",
        "--json"
      ]);
      expect(listed).toMatchObject({
        action: "proof.list",
        store: storePath,
        records: [expect.objectContaining({ id: "sqlite-builder-command-brief", passed: true })]
      });

      const got = await runProofCommand(["get", "sqlite-builder-command-brief", "--store", storePath, "--json"]);
      expect(got).toMatchObject({
        action: "proof.get",
        found: true,
        record: {
          id: "sqlite-builder-command-brief",
          summary: {
            checks: 1
          }
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function writeReceipt(receiptPath: string, status: "passed" | "failed"): Promise<void> {
  await mkdir(path.dirname(receiptPath), { recursive: true });
  await writeFile(
    receiptPath,
    `${JSON.stringify({
      protocol: "omega-builder-visual-proof/v0",
      status,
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
        status,
        viewport: "1440x980",
        assertions: ["saved command brief rendered", "no horizontal overflow"]
      }]
    }, null, 2)}\n`,
    "utf8"
  );
}

async function writeEvidenceReceipt(receiptPath: string): Promise<void> {
  await mkdir(path.dirname(receiptPath), { recursive: true });
  await writeFile(
    receiptPath,
    `${JSON.stringify({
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
    }, null, 2)}\n`,
    "utf8"
  );
}

async function runProofCommand(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const io: ProofCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    }
  };
  const code = await proofCommand(args, io);
  expect(code).toBe(expectedCode);
  return JSON.parse(chunks.join("")) as any;
}
