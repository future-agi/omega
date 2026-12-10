import { afterEach, describe, expect, it, vi } from "vitest";
import { withToolChoiceNoneRecovery } from "./tool-choice-none-recovery.js";
import { createProviderFromModel } from "./models.js";
import { createOneKeyGatewayReplayScope, isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf, withOneKeyGatewayEvidence, type OneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import { oneKeyGatewayRoute, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

const NONE = "Tool choice is none, but model called a tool";
const UNKNOWN = "tool_use_failed: attempted to call tool 'json' which was not in request.tools";
const STATES = ["direct", "started", "true", "unknown", "false-pending", "false-terminal", "false-final", "false-replayable"] as const;
type State = (typeof STATES)[number];
const TRIGGERS = ["none-refusal", "undeclared-auto", "undeclared-none"] as const;
type Trigger = (typeof TRIGGERS)[number];
const PATHS = ["generate", "stream-throw", "stream-event"] as const;
type Path = (typeof PATHS)[number] | "stream-held";
const allowed = (state: State): boolean => state === "direct" || state === "false-pending" || state === "false-replayable";
const request = (trigger: Trigger = "none-refusal", signal?: AbortSignal): ModelRequest => ({
  agent: { name: "fix4b", instructions: "", model: "fix4b" }, messages: [], modalities: ["text"],
  tools: [{ name: "fixture", description: "Synthetic tool", inputSchema: { type: "object", properties: {} } }],
  toolChoice: trigger === "undeclared-auto" ? "auto" : "none", ...(signal === undefined ? {} : { signal })
});
const refusal = (trigger: Trigger): Error => Object.assign(new Error(trigger === "none-refusal" ? NONE : UNKNOWN), { status: 400 });
const reply = (): ModelResponse => ({ content: "recovered", toolCalls: [{ id: "ignored", name: "fixture", arguments: {} }] });
// Exercise transport state through APIs already present at BASE. RED must reach the
// send-count safety assertion, not fail because a GREEN-only attempt helper is missing.
const cleanup: Array<() => Promise<unknown>> = [];
async function publish(state: State): Promise<void> {
  if (state === "direct") return;
  const root = "https://fix4b-state.example.invalid/v1";
  const selected = oneKeyGatewayRoute("futureagi:openai/gpt-4o-mini", { env: {
    AGENTCC_API_KEY: ["sk", "agentcc", "fix4b-state-public-fixture"].join("-"), AGENTCC_BASE_URL: root
  } }, () => undefined);
  if (selected === undefined) throw new Error("Synthetic managed route was not selected.");
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let sends = 0;
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
    sends += 1;
    entered();
    if (state === "started") return new Promise<Response>((_resolve, reject) => {
      cleanup.push(async () => { reject(new Error("synthetic preheader cleanup")); });
    });
    const headers = { "x-agentcc-dispatched": state === "true" ? "true" : state === "unknown" ? "unknown" : "false",
      "x-agentcc-request-id": "fixture-" + state, "retry-after": "0" };
    if (state === "false-terminal") return Response.json({ error: { code: "unsupported_field_for_managed" } }, { status: 400, headers });
    if (state === "false-final" && sends === 1) return Response.json({ error: {
      code: "managed_credits_insufficient", metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" }
    } }, { status: 402, headers });
    if (state === "false-pending") return new Response(new ReadableStream<Uint8Array>({}, { highWaterMark: 0 }), { headers });
    return new Response("{}", { headers });
  });
  const pending = selected.fetch(fetch, state === "false-final" ? { sleep: async () => {} } : false)(
    root + "/chat/completions", { method: "POST", body: "{}" });
  if (state === "started") {
    // Observe physical entry, then leave the request pending until after the tested invocation.
    void pending.catch(() => undefined);
    await started;
    expect(fetch).toHaveBeenCalledTimes(1);
    return;
  }
  if (state === "false-terminal") expect(await caught(() => pending)).toBeDefined();
  else {
    const response = await pending;
    if (state === "false-pending") cleanup.push(async () => response.body?.cancel());
    else await response.text();
  }
  expect(fetch).toHaveBeenCalledTimes(state === "false-final" ? 2 : 1);
}
async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); return undefined; } catch (error) { return error; }
}
async function invoke(provider: ModelProvider, path: Path, input: ModelRequest, events: ModelStreamEvent[] = []): Promise<void> {
  if (path === "generate") { await provider.generate(input); return; }
  for await (const event of provider.stream!(input)) events.push(event);
}
function fixture(path: Path, trigger: Trigger, first: () => void | Promise<void>) {
  let calls = 0;
  const generate = vi.fn<ModelProvider["generate"]>().mockImplementation(async () => {
    if (path === "generate" && ++calls === 1) { await first(); throw refusal(trigger); }
    return reply();
  });
  const stream = vi.fn<NonNullable<ModelProvider["stream"]>>().mockImplementation(async function* () {
    await first();
    if (path === "stream-throw") throw refusal(trigger);
    if (path === "stream-event") { yield { kind: "model.stream.failed", error: refusal(trigger).message }; return; }
    yield { kind: "model.stream.tool_call", toolCall: { id: "held", name: "fixture", arguments: {} } };
    yield { kind: "model.stream.completed", response: { content: "" } };
  });
  return { generate, stream, provider: withToolChoiceNoneRecovery({ id: "fixture", supports: ["text"], generate, stream }) };
}
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.restoreAllMocks(); resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

describe("FIX4b every tool-choice continuation uses the shared replay gate", () => {
  // 72 cases: both resend choices and immediate askInWords, generation/caught-stream/failed-event.
  for (const path of PATHS) for (const trigger of TRIGGERS) for (const state of STATES) {
    it(`${path}/${trigger}/${state}: block terminal authority, preserve direct and replayable-false recovery`, async () => {
      const f = fixture(path, trigger, () => publish(state));
      const events: ModelStreamEvent[] = [];
      const error = await caught(() => invoke(f.provider, path, request(trigger), events));
      expect(f.generate).toHaveBeenCalledTimes(path === "generate" ? (allowed(state) ? 2 : 1) : (allowed(state) ? 1 : 0));
      if (allowed(state)) {
        expect(error).toBeUndefined();
        const recoveredRequest = f.generate.mock.calls.at(-1)![0];
        expect(recoveredRequest.toolChoice).toBe(trigger === "none-refusal" ? "auto" : trigger === "undeclared-auto" ? "none" : undefined);
        if (path !== "generate") expect(events.at(-1)?.response?.toolCalls).toEqual([]);
      } else {
        expect(error).toBeDefined();
        // Assert after the invocation scope has unwound: the outgoing error must own the veto.
        expect(isOneKeyReplayForbidden(error)).toBe(true);
        expect(oneKeyGatewayEvidenceOf(error)?.dispatched).toBe(state === "true" ? true : state === "started" || state === "unknown" ? "unknown" : false);
        expect(events.some((event) => event.kind === "model.stream.completed")).toBe(false);
      }
    });
  }
  // Held-only success is also a resend, even though no provider error was thrown.
  for (const state of STATES) it(`stream-held/${state}: no ungated recovery after empty completion`, async () => {
    const f = fixture("stream-held", "none-refusal", () => publish(state));
    const events: ModelStreamEvent[] = [];
    const error = await caught(() => invoke(f.provider, "stream-held", request(), events));
    expect(f.generate).toHaveBeenCalledTimes(allowed(state) ? 1 : 0);
    expect(events.some((event) => event.kind === "model.stream.tool_call")).toBe(false);
    if (allowed(state)) { expect(error).toBeUndefined(); expect(events.at(-1)?.response?.content).toBe("recovered"); }
    else { expect(isOneKeyReplayForbidden(error)).toBe(true); expect(events.some((event) => event.kind === "model.stream.completed")).toBe(false); }
  });

  // An initially direct refusal is not permanent permission for a later managed send.
  for (const outcome of ["refusal", "empty"] as const) for (const state of STATES) {
    it(`second-send/${outcome}/${state}: recheck before askInWords`, async () => {
      let calls = 0;
      const generate = vi.fn<ModelProvider["generate"]>().mockImplementation(async () => {
        if (++calls === 1) throw refusal("none-refusal");
        if (calls === 2) { await publish(state); if (outcome === "refusal") throw refusal("undeclared-auto"); return { content: "" }; }
        return reply();
      });
      const provider = withToolChoiceNoneRecovery({ id: "second", supports: ["text"], generate });
      const error = await caught(() => provider.generate(request()));
      expect(generate).toHaveBeenCalledTimes(allowed(state) ? 3 : 2);
      if (allowed(state)) {
        expect(error).toBeUndefined();
        expect(generate.mock.calls[2]![0].tools).toEqual([]);
      } else expect(isOneKeyReplayForbidden(error)).toBe(true);
    });
  }

  for (const path of PATHS) for (const trigger of TRIGGERS) it(`${path}/${trigger}: caller abort forbids recovery`, async () => {
    const controller = new AbortController();
    const f = fixture(path, trigger, () => controller.abort(new Error("synthetic cancellation")));
    const error = await caught(() => invoke(f.provider, path, request(trigger, controller.signal)));
    expect(error).toBeDefined();
    expect(f.generate).toHaveBeenCalledTimes(path === "generate" ? 1 : 0);
  });
  it("caller abort forbids held-only completion recovery", async () => {
    const controller = new AbortController();
    const f = fixture("stream-held", "none-refusal", () => controller.abort());
    expect(await caught(() => invoke(f.provider, "stream-held", request("none-refusal", controller.signal)))).toBeDefined();
    expect(f.generate).not.toHaveBeenCalled();
  });
  for (const outcome of ["refusal", "empty"] as const) it(`second-send/${outcome}: cancellation forbids text re-ask`, async () => {
    const controller = new AbortController(); let calls = 0;
    const generate = vi.fn<ModelProvider["generate"]>().mockImplementation(async () => {
      if (++calls === 1) throw refusal("none-refusal");
      controller.abort();
      if (outcome === "refusal") throw refusal("none-refusal");
      return { content: "" };
    });
    const provider = withToolChoiceNoneRecovery({ id: "abort-second", supports: ["text"], generate });
    expect(await caught(() => provider.generate(request("none-refusal", controller.signal)))).toBeDefined();
    expect(generate).toHaveBeenCalledTimes(2);
  });

  const ownedEvidence: readonly (OneKeyGatewayEvidence & { readonly replayForbidden?: true })[] = [
    { dispatched: true as const }, { dispatched: "unknown" as const },
    { dispatched: false as const, final: true as const }, { dispatched: false as const, replayForbidden: true as const }
  ];
  for (const path of PATHS) for (const evidence of ownedEvidence) it(`${path}/error-owned/${JSON.stringify(evidence)}: no ambient scope required`, async () => {
    const error = withOneKeyGatewayEvidence(refusal("none-refusal"), evidence);
    let calls = 0;
    const generate = vi.fn<ModelProvider["generate"]>().mockImplementation(async () => { if (++calls === 1 && path === "generate") throw error; return reply(); });
    const provider = withToolChoiceNoneRecovery({ id: "error-owned", supports: ["text"], generate,
      stream: async function* () {
        if (path === "stream-throw") throw error;
        yield withOneKeyGatewayEvidence({ kind: "model.stream.failed" as const, error: NONE }, evidence);
      } });
    const result = await caught(() => invoke(provider, path, request()));
    expect(isOneKeyReplayForbidden(result)).toBe(true);
    expect(generate).toHaveBeenCalledTimes(path === "generate" ? 1 : 0);
  });

  it("rechecks after stream iterator cleanup, before invoking a selected recovery", async () => {
    const generate = vi.fn<ModelProvider["generate"]>().mockResolvedValue(reply());
    const provider = withToolChoiceNoneRecovery({ id: "cleanup", supports: ["text"], generate,
      stream: async function* () {
        try { yield { kind: "model.stream.failed", error: NONE }; }
        finally { await publish("started"); }
      } });
    const error = await caught(() => invoke(provider, "stream-event", request()));
    expect(isOneKeyReplayForbidden(error)).toBe(true);
    expect(generate).not.toHaveBeenCalled();
  });

  it("consults inherited authority even when the wrapped provider is direct", async () => {
    const scope = createOneKeyGatewayReplayScope();
    const f = fixture("generate", "none-refusal", () => undefined);
    const error = await caught(() => scope.run(async () => { await publish("started"); await f.provider.generate(request()); }));
    expect(error).toBeDefined();
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it("does not leak retained authority between calls on a shared wrapper", async () => {
    let calls = 0;
    const generate = vi.fn<ModelProvider["generate"]>().mockImplementation(async () => {
      if (++calls === 1) { await publish("started"); throw refusal("none-refusal"); }
      if (calls === 2) throw refusal("none-refusal");
      return reply();
    });
    const provider = withToolChoiceNoneRecovery({ id: "isolated", supports: ["text"], generate });
    expect(isOneKeyReplayForbidden(await caught(() => provider.generate(request())))).toBe(true);
    expect((await provider.generate(request())).content).toBe("recovered");
    expect(generate).toHaveBeenCalledTimes(3);
  });

  // Exercise shipped transports as well as the exhaustive scope-state schedules above.
  for (const path of ["generate", "stream-throw"] as const) for (const managed of [true, false]) {
    it(`factory-chain/${path}/${managed ? "managed-manual-wrap" : "direct-groq"}: physical send count`, async () => {
      let sends = 0;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        if (++sends === 1) return new Response(JSON.stringify({ error: { message: NONE } }), {
          status: 400, headers: { "x-agentcc-dispatched": "true" }
        });
        return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "recovered" }, finish_reason: "stop" }] }));
      });
      const transport = createProviderFromModel(managed ? "futureagi:groq/openai/gpt-oss-20b" : "groq:openai/gpt-oss-20b", {
        fetch, retry: false, timeoutMs: 0,
        ...(managed ? { env: { AGENTCC_API_KEY: ["sk", "agentcc", "fix4b-public-fixture"].join("-"), AGENTCC_BASE_URL: "https://fix4b.example.invalid/v1" } }
          : { apiKey: "synthetic-groq-fixture", env: {} })
      });
      // The factory selects managed routing BEFORE its vendor wrapper. Manual wrapping seals the public export too.
      const provider = managed ? withToolChoiceNoneRecovery(transport) : transport;
      const error = await caught(() => invoke(provider, path, request()));
      expect(fetch).toHaveBeenCalledTimes(managed ? 1 : 2);
      if (managed) expect(isOneKeyReplayForbidden(error)).toBe(true);
      else expect(error).toBeUndefined();
    });
  }
});
