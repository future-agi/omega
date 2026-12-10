import { describe, expect, it } from "vitest";
import { runAgent, tool } from "../framework.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./live-matrix.js";

/**
 * LIVE smoke for the live model matrix: on every vendor this machine can reach, one agent turn through the
 * real provider, in which the model calls a tool and answers from its result. A vendor that cannot run is
 * skipped with a title that says why, and the first line printed names every vendor that ran or was
 * skipped, so a skipped run is an honest "not measured", never a fake pass.
 *
 * A local Ollama runs whenever it answers and has the model. A billed vendor also needs
 * `OMEGA_LIVE_MATRIX=1`, so a key in the shell never spends during an ordinary test run. Each vendor gets
 * at most 3 model calls.
 *
 *   ollama serve & ollama pull qwen2.5:0.5b
 *   OMEGA_LIVE_VENDORS=ollama pnpm --filter @omega/core exec vitest run src/testing/live-matrix.live.test.ts
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai OPENAI_API_KEY=... pnpm --filter @omega/core exec vitest run src/testing/live-matrix.live.test.ts
 *
 * `OMEGA_LIVE_MODEL_<VENDOR>` (such as `OMEGA_LIVE_MODEL_OLLAMA=qwen2.5:3b`) names another model, and
 * `OMEGA_LIVE_SPEND_LOG` records each call's usage.
 */

const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[live-matrix.live] ${liveMatrixSummary(matrix)}`);

const TIMEOUT = 180_000; // a local server loads the model on the first call

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    it("calls a tool and answers from its result", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: 3 });
      const looked: string[] = [];
      const getOrderStatus = tool({
        name: "get_order_status",
        description: "Status of one order, by its id such as A-1001.",
        inputSchema: { orderId: "string" },
        execute: ({ orderId }: { orderId: string }) => {
          looked.push(orderId);
          return { orderId, status: "shipped" };
        }
      });
      const result = await runAgent(
        {
          name: "Orders",
          instructions: "Use get_order_status to look orders up.",
          model: model.id,
          tools: [getOrderStatus]
        },
        "What is the status of order A-1001?",
        { providers: [model] }
      );
      console.info(`[live-matrix.live] ${vendor.vendor}: ${model.calls} call(s), usage ${JSON.stringify(model.usage)}`);
      expect(looked).toContain("A-1001");
      expect(String(result.content).toLowerCase()).toContain("shipped");
      expect(model.calls).toBeGreaterThanOrEqual(2);
    });
  });
}
