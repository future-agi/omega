import { readMemoryStoreText } from "./memory-store-reader.test-helper.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { workflowDispatchPolicyReceiptCommand } from "./workflow-dispatch-policy-receipt-command.js";

describe("workflow dispatch-policy-receipt CLI command", () => {
  it("saves, lists, gets, and materializes reviewed dispatch policy receipts into memory", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workflow-dispatch-policy-receipt-command-"));
    try {
      const storePath = path.join(tmp, "dispatch-policy-receipts.json");
      const memoryStorePath = path.join(tmp, "memory.json");

      const saved = await runDispatchPolicyReceiptCommandJson([
        "save",
        "--receipt-id",
        "receipt-cli-routing-lesson",
        "--candidate-id",
        "candidate-fast-reviewer",
        "--memory-id",
        "memory-routing-fast-reviewer",
        "--policy-patch",
        "Prefer control-ready reviewer lane after failed handoff evidence.",
        "--evidence",
        "dispatch-run-eval:eval-cli-routing-lesson",
        "--promotion-gate",
        "minimum-score:0.95",
        "--current-score",
        "0.72",
        "--expected-score",
        "0.96",
        "--score-delta",
        "0.24",
        "--route",
        "review",
        "--reviewer",
        "operator:test",
        "--tag",
        "team-routing",
        "--metadata-json",
        "{\"source\":\"unit-test\"}",
        "--store",
        storePath,
        "--json"
      ]);

      expect(saved).toMatchObject({
        store: storePath,
        receipt: {
          receiptId: "receipt-cli-routing-lesson",
          candidateId: "candidate-fast-reviewer",
          memoryId: "memory-routing-fast-reviewer",
          route: "review",
          reviewerId: "operator:test",
          tags: expect.arrayContaining(["team-routing", "dispatch-policy-promotion", "workflow-communication-policy"])
        },
        summary: {
          candidateId: "candidate-fast-reviewer",
          expectedScore: 0.96,
          scoreDelta: 0.24
        }
      });
      expect(saved.receipt.fingerprint).toMatch(/^[a-f0-9]{64}$/);

      const listed = await runDispatchPolicyReceiptCommandJson([
        "list",
        "--route",
        "review",
        "--store",
        storePath,
        "--json"
      ]);
      expect(listed).toMatchObject({
        count: 1,
        receipts: [expect.objectContaining({ receiptId: "receipt-cli-routing-lesson" })]
      });

      const got = await runDispatchPolicyReceiptCommandJson([
        "get",
        "receipt-cli-routing-lesson",
        "--store",
        storePath,
        "--json"
      ]);
      expect(got.receipt.fingerprint).toBe(saved.receipt.fingerprint);

      const materialized = await runDispatchPolicyReceiptCommandJson([
        "materialize-memory",
        "receipt-cli-routing-lesson",
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--scope",
        "agent",
        "--agent-id",
        "agent:manager",
        "--tag",
        "reviewed-routing",
        "--metadata-json",
        "{\"release\":\"prototype\"}",
        "--json"
      ]);
      expect(materialized).toMatchObject({
        receiptStore: storePath,
        memoryStore: memoryStorePath,
        created: true,
        record: {
          scope: "agent",
          agentId: "agent:manager",
          kind: "procedural",
          tags: expect.arrayContaining(["reviewed-routing"])
        }
      });
      expect(materialized.record.content).toContain("Prefer control-ready reviewer lane");

      const repeated = await runDispatchPolicyReceiptCommandJson([
        "materialize-memory",
        "receipt-cli-routing-lesson",
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--scope",
        "agent",
        "--agent-id",
        "agent:manager",
        "--json"
      ]);
      expect(repeated).toMatchObject({
        created: false,
        record: {
          id: materialized.record.id
        }
      });

      expect(JSON.parse(readMemoryStoreText(memoryStorePath))).toMatchObject({
        records: [expect.objectContaining({ id: materialized.record.id })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints help from the extracted command module", async () => {
    const { output, restore } = captureStdout();
    try {
      await expect(workflowDispatchPolicyReceiptCommand(["help"])).resolves.toBe(0);
      expect(output()).toContain("omega workflow dispatch-policy-receipt");
      expect(output()).toContain("materialize-memory");
    } finally {
      restore();
    }
  });
});

async function runDispatchPolicyReceiptCommandJson(args: string[], expectedCode = 0): Promise<any> {
  const { output, restore } = captureStdout();
  try {
    await expect(workflowDispatchPolicyReceiptCommand(args)).resolves.toBe(expectedCode);
    return JSON.parse(output());
  } finally {
    restore();
  }
}

function captureStdout(): { output(): string; restore(): void } {
  let stdout = "";
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  return {
    output: () => stdout,
    restore: () => writeSpy.mockRestore()
  };
}
