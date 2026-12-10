import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel, ProviderRegistry } from "./models.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger, type OmegaSpendAttemptSettlement } from "./spend-budget.js";
import { isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { oneKeyGatewayRoute, isOneKeyFailoverForbidden, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";

// Synthetic transport only. All imports exist at BASE. Native settlement is deliberately
// outside the adapter and there is no outer retry/router/deadline to retain authority for runtime.
const ROOT = "https://fix4g-refit.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const env = () => ({ AGENTCC_API_KEY: ["sk", "agentcc", "fix4g-public-fixture"].join("-"), AGENTCC_BASE_URL: ROOT });
const EVIDENCE = ["true", "unknown", "missing", "false, true", "false"] as const;
const headers = (dispatch: string) => ({ "x-agentcc-request-id": "fix4g-settlement",
  ...(dispatch === "missing" ? {} : { "x-agentcc-dispatched": dispatch }) });
async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); return undefined; } catch (error) { return error; }
}
afterEach(() => { vi.restoreAllMocks(); resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

describe("FIX4g runtime refit owns native settlement authority", () => {
  for (const streamed of [false, true]) for (const evidence of EVIDENCE) {
    it(`${streamed ? "stream" : "generate"}/${evidence}: no refit after a dispatched or uncertain settled answer`, async () => {
      let sends = 0;
      const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
        expect(String(input)).toBe(ROOT + "/chat/completions");
        const call = ++sends;
        const tool = call <= 3;
        const toolCall = { id: `doc-${call}`, type: "function", function: { name: "read_fixture", arguments: "{}" } };
        // Earlier successful true attempts must not poison a later false attempt in the same run.
        const answerHeaders = headers(call === 4 ? evidence : "true");
        const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
        if (!streamed) return Response.json({ choices: [{ index: 0,
          message: { role: "assistant", content: tool ? "" : "done", ...(tool ? { tool_calls: [toolCall] } : {}) },
          finish_reason: tool ? "tool_calls" : "stop" }], usage }, { headers: answerHeaders });
        const delta = tool ? { tool_calls: [{ index: 0, ...toolCall }] } : { content: "done" };
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }], usage })}\n\ndata: [DONE]\n\n`, {
          headers: { ...answerHeaders, "content-type": "text/event-stream" }
        });
      });
      const leaf = createProviderFromModel(SPEC, { env: env(), fetch: transport, retry: false, timeoutMs: 0 });
      const replacement = new Error("This model's maximum context length is 4096 tokens.");
      let completed = 0;
      const onSettle = vi.fn(async (settlement: OmegaSpendAttemptSettlement) => {
        if (settlement.outcome === "completed" && ++completed === 4) throw replacement;
      });
      const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000, maxRunUsd: 10, reserveOutputTokens: 16,
        priceTable: { [leaf.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } } }, onSettle });
      const provider = createSpendBudgetedModelProvider(leaf, ledger);
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace,
        maxTurns: 8, streaming: streamed ? "auto" : "off",
        tools: new ToolRegistry().register(defineTool({ name: "read_fixture", description: "Read a public in-memory document.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute: async () => "public clause ".repeat(600) })) });
      let content: string | undefined;
      const error = await caught(async () => {
        content = (await runtime.run({ name: "fix4g-refit", instructions: "Read three documents and finish.",
          model: provider.id, tools: ["read_fixture"] }, { input: "Read the documents." })).content;
      });
      const permits = evidence === "false";
      // The primary RED is this behavioral assertion, not a new helper/export or setup failure.
      expect(transport).toHaveBeenCalledTimes(permits ? 5 : 4);
      expect(completed).toBe(permits ? 5 : 4);
      expect(onSettle).toHaveBeenCalledTimes(permits ? 6 : 5);
      expect(ledger.reservedSnapshot().totalTokens).toBe(0);
      const trims = trace.events.filter((event) => event.kind === "model.context_overflow.trimmed" && event.data.trigger === "provider_rejection");
      expect(trims).toHaveLength(permits ? 1 : 0);
      expect(oneKeyGatewayEvidenceOf(replacement)).toBeUndefined();
      if (permits) { expect(error).toBeUndefined(); expect(content).toBe("done"); }
      else {
        expect(error).toBeDefined();
        expect(isOneKeyReplayForbidden(error)).toBe(true);
        expect(modelRequestDispatchState(error, true)).toBe(evidence === "true" ? true : "unknown");
        expect(isOneKeyReplayForbidden(new Error("outer cause", { cause: error }))).toBe(true);
        expect(isOneKeyReplayForbidden(new AggregateError([error]))).toBe(true);
      }
    });
  }
});

describe("FIX4g generic 400 false proof is distinct from classified terminal policy", () => {
  for (const shape of ["no-code", "empty-code", "recognized", "unknown-code", "wrong-status", "final"] as const) {
    it(`${shape}: preserve specialized correction without granting automatic status-only failover`, async () => {
      let sends = 0;
      const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        if (++sends === 1 && shape === "final") return Response.json({ error: { code: "managed_credits_insufficient",
          metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" } } }, { status: 402, headers: { ...headers("false"), "retry-after": "0" } });
        const code = shape === "recognized" ? "unsupported_field_for_managed" : shape === "unknown-code" ? "synthetic_unknown_code"
          : shape === "wrong-status" ? "permission_denied" : shape === "empty-code" ? "" : undefined;
        return Response.json({ error: { message: "This model's maximum context length is 4096 tokens.",
          ...(code === undefined ? {} : { code }) } }, { status: 400, headers: headers("false") });
      });
      const route = oneKeyGatewayRoute(SPEC, { env: env() }, () => undefined);
      if (route === undefined) throw new Error("Synthetic managed route was not selected.");
      const fetch = route.fetch(transport, shape === "final" ? { sleep: async () => {} } : false);
      const error = await caught(() => fetch(ROOT + "/chat/completions", { method: "POST", body: "{}" }));
      expect(transport).toHaveBeenCalledTimes(shape === "final" ? 2 : 1);
      expect(error).toBeDefined();
      expect(modelRequestDispatchState(error, true)).toBe(false);
      expect(isOneKeyReplayForbidden(error)).toBe(true);
      expect(isOneKeyReplayForbidden(error, "context-refit")).toBe(shape !== "no-code" && shape !== "empty-code");
      expect(isOneKeyFailoverForbidden(error)).toBe(true);
    });
  }
});
