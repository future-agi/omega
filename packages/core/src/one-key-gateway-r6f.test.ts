import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import * as gateway from "./one-key-gateway.js";
import { oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { collectModelStream, streamModelResponse } from "./streaming.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";
import type { WorkflowAgentRunOptions } from "./workflow-step-hooks.js";

// Public synthetic fixtures; no environment credentials or network are used.
const KEY = "sk-agentcc-r6f-public-fixture";
const ROOT = "https://r6f.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const A = "01J000000000000000000000001";
const B = "01J000000000000000000000002";
const agent = { id: "r6f", name: "R6F", instructions: "", model: SPEC, memory: false as const };
const request = (): ModelRequest => ({ agent, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] });
const headers = (id = A, dispatched = "true") => ({ "x-agentcc-request-id": id, "x-agentcc-client-request-id": `client-${id}`, "x-agentcc-dispatched": dispatched });
const evidence = (id = A, dispatched: true | false | "unknown" = true) => ({ dispatched, requestId: id, clientRequestId: `client-${id}` });
const policy = () => ({ maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => undefined });
function build(fetch: typeof globalThis.fetch, retry: core.CreateProviderFromModelOptions["retry"] = false): ModelProvider {
  return core.createProviderFromModel(SPEC, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry });
}
type Method = "generate" | "stream";
function success(method: Method, id = A): Response {
  return new Response(method === "generate"
    ? JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })
    : 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: headers(id) });
}
function credit(): Response {
  return new Response(JSON.stringify({ error: { code: "managed_credits_insufficient", metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" } } }), { status: 402, headers: { ...headers(A, "false"), "retry-after": "0" } });
}
async function invoke(provider: ModelProvider, method: Method): Promise<ModelResponse> {
  return method === "generate" ? provider.generate(request()) : collectModelStream(provider.stream!(request()));
}
async function caught(action: () => Promise<unknown>): Promise<unknown> {
  try { await action(); } catch (error) { return error; }
  throw new Error("Expected a fixture failure");
}
function gatewayEvidence(value: unknown): core.OneKeyGatewayEvidence | undefined {
  return (value as { gatewayEvidence?: core.OneKeyGatewayEvidence }).gatewayEvidence;
}
afterEach(() => { gateway.resetOneKeyCatalogueCacheForTests(); core.resetKnownSecretValuesSourcesForTests(); vi.restoreAllMocks(); });

describe("R6F success and attempt ownership", () => {
  for (const method of ["generate", "stream"] as const) {
    it(`${method}: successful ModelResponse retains the exact first-header snapshot`, async () => {
      const wire = success(method);
      const result = await invoke(build(vi.fn<typeof fetch>().mockResolvedValue(wire)), method);
      expect(result.gatewayEvidence).toEqual(evidence());
      expect(result.gatewayEvidence).toBe(oneKeyGatewayEvidenceOf(wire));
      expect(Object.isFrozen(result.gatewayEvidence)).toBe(true);
      wire.headers.set("x-agentcc-request-id", B);
      expect(result.gatewayEvidence).toEqual(evidence());
    });
    it(`${method}: hidden credits retry has two distinct frozen snapshots`, async () => {
      const first = credit();
      const second = success(method, B);
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const result = await invoke(build(fetch, policy()), method);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(oneKeyGatewayEvidenceOf(first)).toEqual(evidence(A, false));
      expect(result.gatewayEvidence).toEqual(evidence(B));
      expect(result.gatewayEvidence).toBe(oneKeyGatewayEvidenceOf(second));
      expect(result.gatewayEvidence).not.toBe(oneKeyGatewayEvidenceOf(first));
      expect(Object.isFrozen(oneKeyGatewayEvidenceOf(first))).toBe(true);
    });
    it(`${method}: credits resend failing before headers is unknown, never the prior identity`, async () => {
      const first = credit();
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(first).mockRejectedValueOnce(new TypeError("fixture pre-header failure"));
      const error = await caught(() => invoke(build(fetch, policy()), method));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(gatewayEvidence(error)).toEqual({ dispatched: "unknown" });
      expect(Object.isFrozen(gatewayEvidence(error))).toBe(true);
      expect(oneKeyGatewayEvidenceOf(first)).toEqual(evidence(A, false));
    });
    it(`${method}: first pre-header failure carries unknown without an identity`, async () => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new TypeError("fixture offline"));
      const error = await caught(() => invoke(build(fetch), method));
      expect(gatewayEvidence(error)).toEqual({ dispatched: "unknown" });
      expect(Object.isFrozen(gatewayEvidence(error))).toBe(true);
    });
    it(`${method}: non-one-key success never acquires evidence from spoofed headers`, async () => {
      const provider = new ChatCompletionsCompatibleProvider({ id: "direct-r6f", model: "fixture", baseUrl: ROOT, fetch: vi.fn<typeof fetch>().mockResolvedValue(success(method)) });
      expect((await invoke(provider, method)).gatewayEvidence).toBeUndefined();
    });
    it(`${method}: WorkflowAgentRunOptions.onModelResponse observes the same frozen snapshot`, async () => {
      const wire = success(method);
      const provider = build(vi.fn<typeof fetch>().mockResolvedValue(wire));
      const seen: ModelResponse[] = [];
      const runtime = new core.OmegaRuntime({ providers: new core.ProviderRegistry().register(provider), trace: new core.InMemoryTraceSink(), streaming: method === "generate" ? "off" : "auto" });
      const hooks: WorkflowAgentRunOptions = { onModelResponse: response => { seen.push(response); } };
      const runner = new core.AgentWorkflowRunner({ runtime, agents: [agent], stepHooks: { agentRunOptions: () => hooks } });
      const run = await runner.run({ id: "r6f", name: "R6F", nodes: [{ id: "call", kind: "agent", config: { agentId: agent.id } }], edges: [], entryNodeIds: ["call"], outputNodeId: "call" }, { input: "hello" });
      expect(run.status).toBe("succeeded");
      expect(seen).toHaveLength(1);
      expect(seen[0]!.gatewayEvidence).toEqual(evidence());
      expect(seen[0]!.gatewayEvidence).toBe(oneKeyGatewayEvidenceOf(wire));
      expect(Object.isFrozen(seen[0]!.gatewayEvidence)).toBe(true);
    });
  }
  for (const final of ["success", "pre-header-failure"] as const) {
    it(`stream retry: ${final} belongs only to its own HTTP attempt`, async () => {
      const first = new Response('data: {"error":{"code":429,"message":"fixture busy"}}\n\n', { headers: headers(A, "false") });
      const second = success("stream", B);
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(first);
      if (final === "success") fetch.mockResolvedValueOnce(second);
      else fetch.mockRejectedValueOnce(new TypeError("fixture final attempt offline"));
      const events: ModelStreamEvent[] = [];
      let error: unknown;
      try { for await (const event of streamModelResponse(build(fetch, policy()), request())) events.push(event); }
      catch (failure) { error = failure; }
      expect(fetch).toHaveBeenCalledTimes(2);
      const starts = events.filter(event => event.metadata?.phase === "headers");
      expect(starts[0]!.gatewayEvidence).toEqual(evidence(A, false));
      if (final === "success") {
        expect(error).toBeUndefined();
        expect(starts).toHaveLength(2);
        expect(starts[1]!.gatewayEvidence).toEqual(evidence(B));
        expect(starts[1]!.gatewayEvidence).not.toBe(starts[0]!.gatewayEvidence);
        const response = events.find(event => event.kind === "model.stream.completed")!.response!;
        expect(response.gatewayEvidence).toBe(starts[1]!.gatewayEvidence);
      } else {
        expect(gatewayEvidence(error)).toEqual({ dispatched: "unknown" });
        expect(events.find(event => event.kind === "model.stream.failed")!.gatewayEvidence).toEqual({ dispatched: "unknown" });
        expect(starts[0]!.gatewayEvidence).toEqual(evidence(A, false));
      }
    });
  }
  it("a reused frozen transport error still gets a fresh evidence object for each attempt", async () => {
    const original = Object.freeze(new TypeError("fixture reused error"));
    const provider = build(vi.fn<typeof fetch>().mockRejectedValue(original));
    const first = await caught(() => provider.generate(request()));
    const second = await caught(() => provider.generate(request()));
    expect(gatewayEvidence(first)).toEqual({ dispatched: "unknown" });
    expect(gatewayEvidence(second)).toEqual({ dispatched: "unknown" });
    expect(gatewayEvidence(first)).not.toBe(gatewayEvidence(second));
  });
  it("keeps the module and root evidence exports equal", () => {
    expect(core.readOneKeyGatewayEvidence).toBe(gateway.readOneKeyGatewayEvidence);
  });
});
