import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runAgent, tool } from "../framework.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./live-matrix.js";

/**
 * LIVE: the call budget holds on a real vendor. The agent must call a tool, which needs a second model
 * call; with `maxCalls: 1` the runtime's second call has to be refused by `withCallBudget` before it
 * reaches the vendor, the run has to fail with the budget message, and the spend log has to hold exactly
 * the one call that was made, with the vendor's usage. One billed call per vendor.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/core exec vitest run src/testing/call-budget.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[call-budget.live] ${liveMatrixSummary(matrix)}`);

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    it("refuses call 2 before the vendor sees it and logs the one billed call", { timeout: 180_000 }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "omega-budget-live-"));
      const spendLog = join(dir, "spend.jsonl");
      try {
        const model = vendor.createModel({ maxCalls: 1, spendLog });
        let looked = 0;
        const getOrderStatus = tool({
          name: "get_order_status",
          description: "Status of one order, by its id such as A-1001.",
          inputSchema: { orderId: "string" },
          execute: ({ orderId }: { orderId: string }) => {
            looked += 1;
            return { orderId, status: "shipped" };
          }
        });
        await expect(
          runAgent(
            { name: "Orders", instructions: "You must call get_order_status for the order the user names before you answer.", model: model.id, tools: [getOrderStatus] },
            "What is the status of order A-1001?",
            { providers: [model] }
          )
        ).rejects.toThrow(/Live call budget: .* may make at most 1 model call\(s\); refusing call 2\./);
        expect(model.calls).toBe(1);
        expect(looked).toBeLessThanOrEqual(1);
        const lines = readFileSync(spendLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { calls: number; usage: { totalTokens?: number } | null });
        expect(lines).toHaveLength(1);
        expect(lines[0]!.calls).toBe(1);
        expect(lines[0]!.usage).not.toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
