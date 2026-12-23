import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { createOmega, modelRouter, runAgent, type OmegaAppOptions } from "./framework.js";
import { createRetryingModelProvider, isRetryingModelProvider } from "./model-retry.js";
import { createProviderFromModel } from "./models.js";
import { withCallBudget } from "./testing/call-budget.js";
import { withReplay } from "./testing/replay-fetch.js";
import { functionModel } from "./testing/scripted-model.js";
import { replyExchange } from "./testing/wire-replies.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, MemoryQuery, ModelProvider, ModelRequest, ModelResponse, RunOutput } from "./types.js";

const identity = { workspaceId: "w", userId: "u", orgId: "o", sessionId: "s" };
const query: MemoryQuery = { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", orgId: "o", limit: 2 };
const policy = { enabled: true, scopes: ["workspace" as const], topK: 2 };
const agent: AgentSpec = { id: "recall-agent", name: "Recall fixture", model: "host", instructions: "Answer from memory.", memory: policy };
const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";
const vendorModel = "openai:gpt-4o-mini";
const selectionInstruction = "Choose the 2 memories most useful for answering the question.";

const retrySetting = process.env.OMEGA_MODEL_RETRY;
afterEach(() => {
  if (retrySetting === undefined) delete process.env.OMEGA_MODEL_RETRY;
  else process.env.OMEGA_MODEL_RETRY = retrySetting;
  vi.restoreAllMocks();
});

async function seed(count = 12): Promise<MemoryStore> {
  const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let index = 0; index < count; index += 1) await store.put({
    scope: "workspace", workspaceId: "w", orgId: "o", content: `orbit ledger note ${index}`, tags: [], importance: 0.5
  });
  return store;
}

/** The named record of a recall that returned the ranked list, as the run output and its `run.finished` event carry it. */
function selectionRecord(output: RunOutput, trace: InMemoryTraceSink) {
  const finished = trace.events.filter((event) => event.kind === "run.finished");
  expect(finished).toHaveLength(1);
  return { output: output.metadata?.["memorySelectionSkipped"], trace: finished[0]!.data["memorySelectionSkipped"] };
}

/** A default `runAgent` with a `vendor:model` string over the wire replay: the selection exchange, then the answer. */
async function vendorRun(store: MemoryStore) {
  const select = replyExchange(vendorModel, { id: "select", text: "[m12]\n[m1]" }, { userIncludes: [selectionInstruction] });
  const answer = replyExchange(vendorModel, { id: "answer", text: "Note 11 and note 0." });
  return withReplay({ exchanges: [select, answer] }, () => runAgent(
    { name: "Recall desk", instructions: "Answer from memory.", model: vendorModel, memory: policy },
    query.text,
    { memory: store, run: identity }
  ));
}

describe("agent recall under the default model retry", () => {
  it("makes the selection call for a default runAgent with a vendor:model string", async () => {
    delete process.env.OMEGA_MODEL_RETRY;
    expect(isRetryingModelProvider(createProviderFromModel(vendorModel))).toBe(true);
    const store = await seed();
    const ranked = await store.search({ ...query, limit: 12 });
    const { result, requests } = await vendorRun(store);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.view.messages.some((message) => message.text.includes(selectionInstruction))).toBe(true);
    expect(requests[1]!.view.messages.some((message) => message.text.includes(selectionInstruction))).toBe(false);
    expect(result.memoriesRecalled?.map((record) => record.id)).toEqual([ranked[11]!.record.id, ranked[0]!.record.id]);
    expect(result.metadata?.["memorySelectionSkipped"]).toBeUndefined();
  });

  it("makes the same selection call with the retry off", async () => {
    process.env.OMEGA_MODEL_RETRY = "off";
    expect(isRetryingModelProvider(createProviderFromModel(vendorModel))).toBe(false);
    const store = await seed();
    const ranked = await store.search({ ...query, limit: 12 });
    const { result, requests } = await vendorRun(store);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.view.messages.some((message) => message.text.includes(selectionInstruction))).toBe(true);
    expect(result.memoriesRecalled?.map((record) => record.id)).toEqual([ranked[11]!.record.id, ranked[0]!.record.id]);
    expect(result.metadata?.["memorySelectionSkipped"]).toBeUndefined();
  });

  it("selects through a retry wrapper behind the run's hard spend budget and meters the call once", async () => {
    const store = await seed();
    const ranked = await store.search({ ...query, limit: 12 });
    const declared = { honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 100 } };
    const host = functionModel({ id: "host", ...declared, respond: (request) => isSelection(request)
      ? { content: "[m12] [m1]", usage: { inputTokens: 100, outputTokens: 2 } }
      : { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } } });
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [createRetryingModelProvider(host)], memory: store, trace, agents: [agent], defaultAgent: agent.id,
      spendBudget: { mode: "block", maxRunTokens: 1000000, priceTable: { host: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } } });
    const output = await app.run(query.text, identity);
    expect(output.content).toBe("answer");
    expect(host.requests.filter(isSelection)).toHaveLength(1);
    expect(host.requests.filter((request) => !isSelection(request))).toHaveLength(1);
    expect(output.memoriesRecalled?.map((record) => record.id)).toEqual([ranked[11]!.record.id, ranked[0]!.record.id]);
    expect((output.metadata?.["usageItems"] as { selector?: Record<string, number> } | undefined)?.selector)
      .toMatchObject({ calls: 1, inputTokens: 100, outputTokens: 2 });
    expect(selectionRecord(output, trace)).toEqual({ output: undefined, trace: undefined });
  });
});

const reasons = {
  route_unresolved: "The run's model provider has no single physical route the selection call can use (a router or fallback chain, or a layer that overrides generate above one), so no selection call was sent.",
  output_limit_unsupported: "The run's model route takes no output limit (a ChatGPT sign-in, for example), and the selection call needs one, so no selection call was sent.",
  budget_refused: "The run's spend budget refused the selection call or could not check it.",
  policy_refused: "A beforeModel hook refused the selection call.",
  selector_error: "The model provider failed the selection call.",
  selector_upstream_error: "The model provider kept failing the selection call with a transient upstream error, after retries.",
  selection_invalid: "The selection reply was not a usable list of memory ids."
} as const;

type Case = {
  readonly label: string;
  readonly code: keyof typeof reasons;
  readonly build: () => { readonly provider: ModelProvider; readonly physical: readonly ReturnType<typeof functionModel>[]; readonly extra?: Partial<OmegaAppOptions> };
};

const answering = (id: string, selection: (request: ModelRequest) => ModelResponse | string = () => "[m12] [m1]") =>
  functionModel({ id, supports: ["text"], respond: (request) => isSelection(request) ? selection(request) : "answer" });

const cases: readonly Case[] = [
  { label: "a fallback chain", code: "route_unresolved", build: () => {
    const primary = answering("primary"); const alternate = answering("alternate");
    return { provider: modelRouter({ id: "host", providers: [primary, alternate], fallbackOnError: true }), physical: [primary, alternate] };
  } },
  { label: "a retry wrapper over a fallback chain", code: "route_unresolved", build: () => {
    const primary = answering("primary"); const alternate = answering("alternate");
    const router = modelRouter({ id: "host", providers: [primary, alternate], fallbackOnError: true });
    return { provider: createRetryingModelProvider(router), physical: [primary, alternate] };
  } },
  { label: "a layer that overrides generate above a retry wrapper", code: "route_unresolved", build: () => {
    const host = answering("host");
    return { provider: withCallBudget(createRetryingModelProvider(host), { maxCalls: 10, label: "fixture" }), physical: [host] };
  } },
  { label: "a provider failure", code: "selector_error", build: () => {
    const host = answering("host", () => { throw new Error("private provider detail"); });
    return { provider: host, physical: [host] };
  } },
  { label: "a provider that keeps answering 502", code: "selector_upstream_error", build: () => {
    const host = answering("host", () => { throw Object.assign(new Error("private provider detail"), { status: 502 }); });
    return { provider: host, physical: [host] };
  } },
  { label: "a route that takes no output limit", code: "output_limit_unsupported", build: () => {
    const host = Object.defineProperty(answering("host"), "honorsMaxOutputTokens", { value: false });
    return { provider: host, physical: [host] };
  } },
  { label: "a spend cap", code: "budget_refused", build: () => {
    const host = answering("host");
    return { provider: host, physical: [host], extra: { spendBudget: { mode: "warn", maxRunTokens: 1,
      priceTable: { host: { inputPerMillionUsd: 1000000, outputPerMillionUsd: 1000000 } } } } };
  } },
  { label: "a beforeModel refusal", code: "policy_refused", build: () => {
    const host = answering("host");
    return { provider: host, physical: [host], extra: { middleware: [{ name: "selection-refusal", beforeModel: (request: ModelRequest) => {
      if (isSelection(request)) throw new Error("private policy detail");
    } }] } };
  } },
  { label: "an unusable reply", code: "selection_invalid", build: () => {
    const host = answering("host", () => "not a list of ids");
    return { provider: host, physical: [host] };
  } }
];

describe("the run's record of a recall that returned the ranked list", () => {
  it.each(cases)("names $code for $label, in the run output and its run.finished event", async ({ code, build }) => {
    const store = await seed();
    const baseline = await store.search(query);
    const { provider, physical, extra } = build();
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [provider], memory: store, trace, agents: [agent], defaultAgent: agent.id, streaming: "off", ...extra });
    const output = await app.run(query.text, identity);
    expect(output.content).toBe("answer");
    expect(output.memoriesRecalled?.map((record) => record.id)).toEqual(baseline.map((row) => row.record.id));
    if (code === "route_unresolved" || code === "output_limit_unsupported" || code === "budget_refused" || code === "policy_refused") {
      for (const model of physical) expect(model.requests.filter(isSelection)).toHaveLength(0);
    }
    const expected = [{ code, reason: reasons[code] }];
    expect(selectionRecord(output, trace)).toEqual({ output: expected, trace: expected });
    expect(JSON.stringify([output, trace.events])).not.toMatch(/private (provider|policy) detail/);
  });

  it("carries no record when the selection call answered", async () => {
    const store = await seed();
    const ranked = await store.search({ ...query, limit: 12 });
    const host = answering("host");
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [host], memory: store, trace, agents: [agent], defaultAgent: agent.id });
    const output = await app.run(query.text, identity);
    expect(host.requests.filter(isSelection)).toHaveLength(1);
    expect(output.memoriesRecalled?.map((record) => record.id)).toEqual([ranked[11]!.record.id, ranked[0]!.record.id]);
    expect(selectionRecord(output, trace)).toEqual({ output: undefined, trace: undefined });
  });

  it("carries no record when no more memories matched than the recall keeps", async () => {
    const store = await seed(2);
    const host = answering("host");
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [host], memory: store, trace, agents: [agent], defaultAgent: agent.id });
    const output = await app.run(query.text, identity);
    expect(host.requests.filter(isSelection)).toHaveLength(0);
    expect(output.memoriesRecalled).toHaveLength(2);
    expect(selectionRecord(output, trace)).toEqual({ output: undefined, trace: undefined });
  });
});
