import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, StructuredResponsesProvider, type AgentSpec, type ModelRequest } from "./index.js";
import { captureOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";

// The paths that send a request again after a 400 on a provider default (reasoning.summary, service_tier, the Anthropic
// provider defaults) do not send it again when the failure carries one-key gateway evidence that forbids a replay: the
// original failure surfaces after exactly one request. A pre-dispatch refusal keeps its one retry.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "m", sandbox: { mode: "none" } };
const request = (): ModelRequest => ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never);
const completed = { id: "resp_1", object: "response", status: "completed", model: "m", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
const messageBody = { id: "msg", model: "claude-test", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 2 } };

type Evidence = "dispatched" | "final" | "unknown" | "predispatch";
const EVIDENCE: readonly Evidence[] = ["dispatched", "final", "unknown"];
/** A 400 from the gateway: `dispatched` header true, a final false-dispatch, no header, or an authoritative pre-dispatch false. */
function gateway400(body: unknown, evidence: Evidence): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (evidence === "dispatched") headers["x-agentcc-dispatched"] = "true";
  if (evidence === "final" || evidence === "predispatch") headers["x-agentcc-dispatched"] = "false";
  const response = new Response(JSON.stringify(body), { status: 400, headers });
  captureOneKeyGatewayEvidence(response, evidence === "final");
  return response;
}
const openAiError = (param: string, message: string) => ({ error: { message, type: "invalid_request_error", param, code: "unsupported_value" } });
const summaryRefusal = openAiError("reasoning.summary", "Your organization must be verified to generate reasoning summaries. Param: reasoning.summary");
const tierRefusal = openAiError("service_tier", "Unsupported value: service_tier. Param: service_tier");
const anthropicRefusal = { type: "error", error: { type: "invalid_request_error", message: "context_management: Extra inputs are not permitted" } };

function responses(first: () => Response) {
  const bodies: Record<string, any>[] = [];
  let calls = 0;
  const provider = new StructuredResponsesProvider({
    id: "openai-responses:m", model: "m", baseUrl: "https://api.openai.com/v1", apiKey: "k", reasoningEffort: "low",
    fetch: async (_url: unknown, init: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return calls++ === 0 ? first() : Response.json(completed); }
  } as never);
  return { provider, bodies };
}
function anthropic(first: () => Response) {
  const bodies: any[] = [];
  let calls = 0;
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-defaults", model: "claude-test", authMode: "apiKey", token: () => "sk-ant-api03-x", serverTools: {},
    fetch: (async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return calls++ === 0 ? first() : new Response(JSON.stringify(messageBody), { status: 200, headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch
  } as never);
  return { provider, bodies };
}

describe.each([
  ["Responses reasoning.summary retry", summaryRefusal, (e: Evidence) => responses(() => gateway400(summaryRefusal, e)), (b: any) => b.reasoning?.summary === undefined],
  ["Responses service_tier retry", tierRefusal, (e: Evidence) => responses(() => gateway400(tierRefusal, e)), (b: any) => b.service_tier === undefined],
  ["Anthropic provider defaults retry", anthropicRefusal, (e: Evidence) => anthropic(() => gateway400(anthropicRefusal, e)), (b: any) => b.context_management === undefined]
] as const)("%s", (_name, _refusal, build, droppedIn) => {
  it.each(EVIDENCE)("sends one request and surfaces the failure when the 400 carries %s evidence", async (evidence) => {
    const { provider, bodies } = build(evidence);
    await expect(provider.generate(request())).rejects.toMatchObject({ status: 400 });
    expect(bodies).toHaveLength(1);
  });
  it("still retries once, without the refused field, after a pre-dispatch refusal", async () => {
    const { provider, bodies } = build("predispatch");
    await provider.generate(request());
    expect(bodies).toHaveLength(2);
    expect(droppedIn(bodies[1])).toBe(true);
  });
});
