/**
 * LIVE: a real `runAgent` traced to the real Future AGI platform with real keys.
 *
 * Gated on keys, never in CI. The model is scripted, so the only network call is the trace export.
 * vitest.setup.ts removes FI_* from every test's environment so a developer's own keys never turn
 * tracing on by accident; this file takes them under other names instead:
 *
 *   OMEGA_TEST_FI_API_KEY="$FI_API_KEY" OMEGA_TEST_FI_SECRET_KEY="$FI_SECRET_KEY" \
 *     pnpm --filter @omega/core exec vitest run src/futureagi-tracing.live.test.ts
 *
 * OMEGA_TEST_FI_BASE_URL points at another Future AGI deployment (default: the product default,
 * https://api.futureagi.com). Each test sends one trace to the project `omega-live-test`. What it
 * proves: the platform accepts the request Omega builds (2xx, nothing dropped). Open the project in
 * Future AGI's Observe view to see the trace; that last look is by eye.
 */

import { afterEach, describe, expect, it } from "vitest";
import { agent, runAgent, tool } from "./framework.js";
import { FutureAgiTraceExporter } from "./futureagi-exporter.js";
import { closeFutureAgiTracing, resolveFutureAgiTraceSink } from "./futureagi-tracing.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider } from "./types.js";

const API_KEY = process.env.OMEGA_TEST_FI_API_KEY?.trim() ?? "";
const SECRET_KEY = process.env.OMEGA_TEST_FI_SECRET_KEY?.trim() ?? "";
const BASE_URL = process.env.OMEGA_TEST_FI_BASE_URL?.trim();
const live = API_KEY !== "" && SECRET_KEY !== "";
const PROJECT = "omega-live-test";

function orderDesk(): { model: ModelProvider; desk: ReturnType<typeof agent> } {
  const model: ModelProvider = {
    id: "acme:desk-1",
    supports: ["text"],
    async generate(request) {
      const answered = request.messages.some((message) => message.role === "tool");
      return answered
        ? { content: "Order A-1042 has shipped.", usage: { inputTokens: 61, outputTokens: 7, totalTokens: 68 } }
        : {
            content: "",
            toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-1042" } }],
            usage: { inputTokens: 40, outputTokens: 12, totalTokens: 52 }
          };
    }
  };
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const desk = agent({ id: "order-desk", name: "Order desk", instructions: "Call lookup_order, then answer.", model: model.id, tools: [lookupOrder] });
  return { model, desk };
}

const VARIABLES = ["FI_API_KEY", "FI_SECRET_KEY", "FI_BASE_URL", "FI_PROJECT_NAME"] as const;

afterEach(async () => {
  await closeFutureAgiTracing();
  for (const name of VARIABLES) delete process.env[name];
});

describe.skipIf(!live)("Future AGI tracing against the real platform", () => {
  it("traces a plain runAgent call with the two keys set, and the platform accepts it", async () => {
    Object.assign(process.env, { FI_API_KEY: API_KEY, FI_SECRET_KEY: SECRET_KEY, FI_PROJECT_NAME: PROJECT });
    if (BASE_URL !== undefined && BASE_URL !== "") process.env.FI_BASE_URL = BASE_URL;
    const { model, desk } = orderDesk();
    const result = await runAgent(desk, "Where is order A-1042?", { providers: [model] });
    expect(result.content).toBe("Order A-1042 has shipped.");

    const sink = resolveFutureAgiTraceSink(process.env);
    expect(sink).toBeDefined();
    await sink!.flush();
    const stats = sink!.stats();
    console.log(`future agi: ${stats.exported} spans accepted, ${stats.failedPosts} failed posts, dropped ${JSON.stringify(stats.dropped)}`);
    expect(stats.failedPosts).toBe(0);
    expect(stats.exported).toBeGreaterThan(0);
  }, 60_000);

  it("FutureAgiTraceExporter.export gets a 2xx for one run's events", async () => {
    const endpoint = BASE_URL === undefined || BASE_URL === "" ? undefined : `${BASE_URL.replace(/\/+$/, "")}/tracer/v1/traces`;
    const exporter = new FutureAgiTraceExporter({ apiKey: API_KEY, secretKey: SECRET_KEY, projectName: PROJECT, ...(endpoint ? { endpoint } : {}) });
    const trace = new InMemoryTraceSink();
    const { model, desk } = orderDesk();
    const result = await runAgent(desk, "Where is order A-1042?", { providers: [model], trace });
    const response = await exporter.export(await trace.list(result.traceId));
    exporter.close();
    console.log(`future agi: export answered HTTP ${response.status}`);
    expect(response.status).toBeGreaterThanOrEqual(200);
    expect(response.status).toBeLessThan(300);
  }, 60_000);
});

describe("the live test's gate", () => {
  it("runs only with both keys, which vitest.setup.ts never supplies", () => {
    expect(process.env.FI_API_KEY).toBeUndefined();
    expect(live).toBe(API_KEY !== "" && SECRET_KEY !== "");
  });
});
