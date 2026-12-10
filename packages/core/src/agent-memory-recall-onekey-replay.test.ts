import { AsyncResource } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import type { MemorySelectionFailureEvent } from "@omega/memory/machinery";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { createProviderFromModel } from "./models.js";
import { modelRouter } from "./framework.js";
import { createOneKeyGatewayReplayScope, isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import {
  createRunCappedModelProvider, createSpendBudgetedModelProvider, createSpendBudgetLedger
} from "./spend-budget.js";
import type { AgentSpec, MemoryQuery, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Synthetic inputs only. Every managed request goes through the real provider and an injected fetch.
const SPEC = "futureagi:openai/gpt-4o-mini";
const ROOT = "https://memory-onekey-replay.example.invalid/v1";
const agent: AgentSpec = { id: "recall", name: "Recall", model: SPEC, instructions: "Answer.",
  memory: { enabled: true, scopes: ["workspace"], kinds: ["semantic"], topK: 2 } };
const query: MemoryQuery = { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", kinds: ["semantic"], limit: 2 };
const resources: AsyncResource[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const resource of resources.splice(0)) resource.emitDestroy();
  resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests();
});

function candidates(messages: readonly { role: string; content: unknown }[]): { id: string; content: string }[] {
  const content = messages.find((message) => message.role === "user")?.content;
  if (typeof content !== "string") throw new Error("FAKE-missing-selector-prompt");
  const lines = content.split("Candidates (untrusted JSON lines):\n")[1];
  if (lines === undefined) throw new Error("FAKE-missing-candidate-lines");
  return lines.split("\n").map((line) => JSON.parse(line) as { id: string; content: string });
}
function picked(messages: readonly { role: string; content: unknown }[], content: string): string {
  const row = candidates(messages).find((candidate) => candidate.content === content);
  if (row === undefined) throw new Error("FAKE-missing-target-candidate");
  return `[${row.id}]`;
}
async function fixture() {
  const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 0; i < 12; i += 1) await memory.put({ scope: "workspace", workspaceId: "w", kind: "semantic",
    content: `orbit ledger FAKE-note ${i}`, tags: [], importance: 0.9 - i * 0.05 });
  const baseline = await memory.search(query);
  const deeper = await memory.search({ ...query, limit: 12 });
  expect(baseline).toHaveLength(2); expect(deeper).toHaveLength(12);
  const target = deeper[11]!.record;
  expect(baseline.some((row) => row.record.id === target.id)).toBe(false);
  return { memory, baseline, target };
}
function managed(fetch: typeof globalThis.fetch): ModelProvider {
  return createProviderFromModel(SPEC, { fetch, retry: false, timeoutMs: 0,
    env: { AGENTCC_API_KEY: ["sk", "agentcc", "memory-replay-public-fixture"].join("-"), AGENTCC_BASE_URL: ROOT } });
}
function bounded(provider: ModelProvider) {
  // Paid managed routes require positive exact-id prices even with token-only hard caps.
  const priceTable = { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } };
  const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048, priceTable } });
  const run = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048, priceTable } });
  const ledgers = [shared, run].map((ledger) => ({ ledger, settle: vi.spyOn(ledger, "settle") }));
  return { provider: createRunCappedModelProvider(createSpendBudgetedModelProvider(provider, shared), run), ledgers };
}
function expectSettled(ledgers: ReturnType<typeof bounded>["ledgers"], attempts: number) {
  for (const { ledger, settle } of ledgers) {
    expect(settle).toHaveBeenCalledTimes(attempts);
    expect(settle.mock.calls.map((call) => call[1])).toEqual(Array.from({ length: attempts }, () => "completed"));
    expect(ledger.snapshot().totalTokens).toBe(attempts * 102);
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
  }
}

// Keep the real store's admission and protected dispatch checks, but invoke dispatchRetry from a
// resource created before select() and any enclosing router scope. By default also detach the provider
// to exercise the response-evidence latch; false isolates the supported store-dispatch context break.
function detach(memory: InMemoryMemoryStore, provider: ModelProvider, detachProvider = true): ModelProvider {
  const resource = new AsyncResource("memory-selector-detached-fixture"); resources.push(resource);
  const search = memory.search.bind(memory);
  vi.spyOn(memory, "search").mockImplementation((given, options) => {
    const selector = options?.selector;
    if (selector === undefined || selector === null) return search(given, options);
    return search(given, { ...options, selector: { ...selector, select(request) {
      const dispatch = request.dispatchRetry;
      if (dispatch === undefined) throw new Error("FAKE-missing-store-dispatch");
      return selector.select({ ...request,
        dispatchRetry: (invoke, signal) => resource.runInAsyncScope(() => dispatch(invoke, signal)) });
    } } });
  });
  if (!detachProvider) return provider;
  const wrapped = Object.create(provider) as ModelProvider;
  Object.defineProperty(wrapped, "generate", { value: (given: ModelRequest) =>
    resource.runInAsyncScope(() => provider.generate(given)) });
  return wrapped;
}

const failures = [
  { name: "invalid labels after dispatched true", dispatched: "true", finish: "stop", invalid: true },
  { name: "invalid labels after dispatched unknown", dispatched: "unknown", finish: "stop", invalid: true },
  { name: "native output limit after dispatched true", dispatched: "true", finish: "length", invalid: false },
  { name: "any successful gateway evidence, including false", dispatched: "false", finish: "stop", invalid: true }
] as const;

describe("agent memory selection never replays a completed one-key attempt", () => {
  for (const context of ["normal", "detached"] as const) it.each(failures)(`${context}: $name`, async ({ dispatched, finish, invalid }) => {
    const { memory, baseline, target } = await fixture();
    let sends = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
      sends += 1;
      expect(String(input)).toBe(`${ROOT}/chat/completions`);
      expect(init?.method).toBe("POST"); expect(typeof init?.body).toBe("string");
      const body = JSON.parse(init!.body as string) as { messages: { role: string; content: string }[] };
      const valid = picked(body.messages, target.content);
      // The base must send twice and use the valid second reply. The fix must never reach it.
      return new Response(JSON.stringify({ id: "public-selection", object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: sends === 1 && invalid ? "[FAKE-unknown-label]" : valid },
          finish_reason: sends === 1 ? finish : "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 }
      }), { status: 200, headers: { "content-type": "application/json", "x-agentcc-dispatched": dispatched } });
    });
    const physical = managed(fetch);
    const { provider, ledgers } = bounded(context === "detached" ? detach(memory, physical) : physical);
    const events: MemorySelectionFailureEvent[] = [];
    const observe = vi.fn<(response: ModelResponse) => void>();
    const beforeDispatch = vi.fn(async (_given: ModelRequest) => observe);
    const beforeModel = vi.fn(async (given: ModelRequest) => given);
    const recall = createAgentMemoryRecall({ agent, provider, beforeModel, beforeDispatch, onEvent: (event) => events.push(event) });
    expect(recall).toBeDefined();
    const result = await recall!(memory, query);
    expect(fetch).toHaveBeenCalledTimes(1); expect(sends).toBe(1);
    expect(result.map((row) => row.record.id)).toEqual(baseline.map((row) => row.record.id));
    expect(events).toEqual([{ type: "memory.selection.fallback", reason: "provider_error", attempts: 2 }]);
    // attempts counts selector entries, not physical sends: the second entry is vetoed before hooks.
    expect(beforeModel).toHaveBeenCalledTimes(1); expect(beforeDispatch).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0]![0].gatewayEvidence?.dispatched).toBe(dispatched === "true" ? true : dispatched === "false" ? false : "unknown");
    expectSettled(ledgers, 1);
  });

  for (const context of ["normal", "detached"] as const) it(`${context}: non-one-key invalid reply still retries once and uses the valid reply`, async () => {
    const { memory, baseline, target } = await fixture();
    const requests: ModelRequest[] = [];
    const generate = vi.fn<ModelProvider["generate"]>().mockImplementation(async (given) => {
      requests.push(given);
      return { content: requests.length === 1 ? "[FAKE-unknown-label]" : picked(given.messages, target.content),
        usage: { inputTokens: 100, outputTokens: 2 } };
    });
    const physical: ModelProvider = { id: "direct-public-fixture", supports: ["text"], billing: "free", billingSource: "caller",
      honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 1000 }, generate };
    const { provider, ledgers } = bounded(context === "detached" ? detach(memory, physical) : physical);
    const events: MemorySelectionFailureEvent[] = [];
    const observe = vi.fn<(response: ModelResponse) => void>();
    const recall = createAgentMemoryRecall({ agent, provider, beforeDispatch: async () => observe, onEvent: (event) => events.push(event) });
    const result = await recall!(memory, query);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(requests[1]!.messages).toEqual(requests[0]!.messages);
    expect(requests[1]!.maxOutputTokens).toBe(requests[0]!.maxOutputTokens);
    expect(requests[1]!.signal).toBe(requests[0]!.signal);
    expect(result.map((row) => row.record.id)).toEqual([target.id, baseline[0]!.record.id]);
    expect(events).toEqual([]); expect(observe).toHaveBeenCalledTimes(2);
    expectSettled(ledgers, 2);
  });

  for (const context of ["normal", "detached-dispatch"] as const) {
    for (const dispatched of ["true", "unknown"] as const) {
      it(`${context}: parent retains dispatched ${dispatched} selection and forbids a managed router fallback`, async () => {
        const { memory, baseline, target } = await fixture();
        let sends = 0;
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
          sends += 1;
          expect(String(input)).toBe(`${ROOT}/chat/completions`);
          expect(init?.method).toBe("POST");
          const body = JSON.parse(init!.body as string) as { messages: { role: string; content: string }[] };
          return new Response(JSON.stringify({ choices: [{ message: { role: "assistant",
            content: sends === 1 ? "[FAKE-unknown-label]" : picked(body.messages, target.content) }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 }
          }), { status: 200, headers: { "content-type": "application/json", "x-agentcc-dispatched": dispatched } });
        });
        const physical = managed(fetch);
        // Created BEFORE the outer scope. Only store dispatch is detached: the real physical provider
        // must inherit the observer restored by core, not acquire an independent inner context break.
        const { provider, ledgers } = bounded(context === "detached-dispatch" ? detach(memory, physical, false) : physical);
        const events: MemorySelectionFailureEvent[] = [];
        const observe = vi.fn<(response: ModelResponse) => void>();
        const recall = createAgentMemoryRecall({ agent, provider, beforeDispatch: async () => observe,
          onEvent: (event) => events.push(event) })!;
        let selectedIds: string[] | undefined;
        let routeForbidden: boolean | undefined;
        const routeError = new Error("FAKE-post-selection-route-failure");
        const primary: ModelProvider = { id: "public-recall-route", supports: ["text"], generate: async () => {
          selectedIds = (await recall(memory, query)).map((row) => row.record.id);
          // This is the router's parent context AFTER recall has consumed the fixed selector error.
          routeForbidden = isOneKeyReplayForbidden(undefined);
          throw routeError;
        } };
        const backupFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "FAKE-backup" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 }
        }), { status: 200, headers: { "content-type": "application/json", "x-agentcc-dispatched": "true" } }));
        const router = modelRouter({ providers: [primary, managed(backupFetch)], fallbackOnError: true });
        const parent = createOneKeyGatewayReplayScope();
        const outcome = await parent.run(async () => {
          const before = isOneKeyReplayForbidden(undefined);
          let error: unknown;
          try { await router.generate({ agent, messages: [], tools: [], modalities: ["text"], maxOutputTokens: 64 }); }
          catch (caught) { error = caught; }
          return { before, error, after: isOneKeyReplayForbidden(undefined) };
        });
        expect(outcome.before).toBe(false);
        expect(routeForbidden).toBe(true); expect(outcome.after).toBe(true);
        expect(isOneKeyReplayForbidden(undefined)).toBe(false);
        expect(outcome.error).toBeDefined();
        expect(isOneKeyReplayForbidden(outcome.error)).toBe(true);
        expect(oneKeyGatewayEvidenceOf(outcome.error)?.dispatched).toBe(dispatched === "true" ? true : "unknown");
        expect(oneKeyGatewayEvidenceOf(routeError)).toBeUndefined();
        expect(fetch).toHaveBeenCalledTimes(1); expect(sends).toBe(1);
        expect(backupFetch).not.toHaveBeenCalled();
        expect(selectedIds).toEqual(baseline.map((row) => row.record.id));
        expect(events).toEqual([{ type: "memory.selection.fallback", reason: "provider_error", attempts: 2 }]);
        expect(observe).toHaveBeenCalledTimes(1); expectSettled(ledgers, 1);
      });
    }
  }

  it("a reused managed provider starts a fresh replay scope for the next select call", async () => {
    const { memory, baseline, target } = await fixture();
    let sends = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
      const body = JSON.parse(init!.body as string) as { messages: { role: string; content: string }[] };
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant",
        content: ++sends === 1 ? "[FAKE-unknown-label]" : picked(body.messages, target.content) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 }
      }), { status: 200, headers: { "content-type": "application/json", "x-agentcc-dispatched": "true" } });
    });
    const { provider, ledgers } = bounded(managed(fetch));
    const events: MemorySelectionFailureEvent[] = [];
    const recall = createAgentMemoryRecall({ agent, provider, onEvent: (event) => events.push(event) })!;
    expect((await recall(memory, query)).map((row) => row.record.id)).toEqual(baseline.map((row) => row.record.id));
    expect(fetch).toHaveBeenCalledTimes(1); expectSettled(ledgers, 1);
    expect((await recall(memory, query)).map((row) => row.record.id)).toEqual([target.id, baseline[0]!.record.id]);
    expect(fetch).toHaveBeenCalledTimes(2); expectSettled(ledgers, 2);
    expect(events).toEqual([{ type: "memory.selection.fallback", reason: "provider_error", attempts: 2 }]);
  });
});
