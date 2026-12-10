import { describe, expect, it, vi } from "vitest";
import {
  OpenAIResponsesMcpApprovalRequiredError,
  StructuredResponsesProvider,
  type ModelRequest,
  type StructuredResponsesOptions
} from "./index.js";
import { captureOneKeyGatewayEvidence, withOneKeyGatewayEvidence, type OneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";

// Approval rounds of the Responses `mcpServers` option: each extra POST /responses follows only a completed response
// whose one-key evidence, if any, is a settled dispatch, and stays inside the call's deadlines. Deterministic fixtures:
// an injected fetch, no network.

const request: ModelRequest = {
  agent: { id: "mcp", name: "Mcp", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "Roll a die." }],
  modalities: ["text"]
};
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}" };
const SERVER = { label: "dice", url: "https://mcp.example.test/sse", requireApproval: "always" as const };

type Kind = "dispatched" | "unknown" | "final" | "coded" | "settled";

/** A response carrying the evidence the one-key transport would capture, built the way the transport builds it. */
function answer(kind: Kind | undefined, status: string, output: Record<string, unknown>[]): Response {
  const header = kind === "dispatched" || kind === "settled" ? { "x-agentcc-dispatched": "true" } : kind === undefined || kind === "unknown" ? {} : { "x-agentcc-dispatched": "false" };
  const response = Response.json({ id: "resp_1", model: "test", status, output, usage: { input_tokens: 5, output_tokens: 2 } }, { headers: header });
  if (kind === "coded") {
    const evidence: OneKeyGatewayEvidence = Object.freeze(Object.defineProperty({ dispatched: false as const }, "replayForbidden", { value: true }));
    return withOneKeyGatewayEvidence(response, evidence);
  }
  if (kind !== undefined) captureOneKeyGatewayEvidence(response, kind === "final" || kind === "settled");
  return response;
}

function harness(first: () => Response, extra: Partial<StructuredResponsesOptions> & { delayMs?: number } = {}) {
  let posts = 0;
  const { delayMs, ...options } = extra;
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    posts += 1;
    if (posts === 1) return first();
    return answer(undefined, "completed", [MESSAGE]);
  });
  const provider = new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch,
    mcpServers: [SERVER],
    mcpApproval: async () => { if (delayMs !== undefined) await new Promise((r) => setTimeout(r, delayMs)); return true; },
    ...options
  } as StructuredResponsesOptions);
  return { provider, posts: () => posts };
}

async function rejection(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); } catch (error) { return error; }
  return undefined;
}

describe("MCP approval rounds follow only a completed response", () => {
  for (const kind of ["dispatched", "unknown", "final", "coded"] as const) {
    it(`${kind}: a first answer with replay-forbidden one-key evidence sends no approval round`, async () => {
      const t = harness(() => answer(kind, "completed", [ASK]));
      const error = await rejection(() => t.provider.generate(request));
      expect(t.posts()).toBe(1);
      expect(error).toBeInstanceOf(Error);
    });
  }

  for (const status of ["incomplete", "in_progress", "failed"]) {
    it(`a first response with status ${status} that carries approval requests sends no round and throws a typed error`, async () => {
      const t = harness(() => answer(undefined, status, [ASK]));
      const error = await rejection(() => t.provider.generate(request));
      expect(t.posts()).toBe(1);
      expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
      expect(String((error as Error).message)).not.toContain("sides");
    });
  }

  it("a completed one-key gateway response that was dispatched and settled sends exactly one round", async () => {
    const t = harness(() => answer("settled", "completed", [ASK]));
    const response = await t.provider.generate(request);
    expect(t.posts()).toBe(2);
    expect(response.content).toBe("done");
  });

  it("a one-key gateway response that was dispatched but is not settled sends no round", async () => {
    const t = harness(() => answer("dispatched", "completed", [ASK]));
    const error = await rejection(() => t.provider.generate(request));
    expect(t.posts()).toBe(1);
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
  });

  it("a settled gateway response whose status is not completed sends no round", async () => {
    const t = harness(() => answer("settled", "incomplete", [ASK]));
    const error = await rejection(() => t.provider.generate(request));
    expect(t.posts()).toBe(1);
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
  });

  it("a round whose own request fails after dispatch is not sent again", async () => {
    let posts = 0;
    const provider = new StructuredResponsesProvider({
      id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", mcpServers: [SERVER], mcpApproval: async () => true,
      fetch: vi.fn(async () => {
        posts += 1;
        if (posts === 1) return answer("settled", "completed", [ASK]);
        const failed = new Response("{\"error\":{\"message\":\"server error\"}}", { status: 500, headers: { "x-agentcc-dispatched": "true" } });
        captureOneKeyGatewayEvidence(failed, true);
        return failed;
      })
    } as StructuredResponsesOptions);
    await rejection(() => provider.generate(request));
    expect(posts).toBe(2);
  });

  it("pin: a completed response with approval requests sends exactly one round", async () => {
    const t = harness(() => answer(undefined, "completed", [ASK]));
    const response = await t.provider.generate(request);
    expect(t.posts()).toBe(2);
    expect(response.content).toBe("done");
  });
});

describe("MCP approval rounds respect the call's headroom", () => {
  it("pin: a hard spend budget is refused before any request is sent", () => {
    const t = harness(() => answer(undefined, "completed", [ASK]));
    expect(() => t.provider.hardBudget.estimateInputTokens(request)).toThrow(/mcpServers/);
    expect(t.posts()).toBe(0);
  });

  it("a wall-clock limit used up while the handler decides sends no round 2", async () => {
    const t = harness(() => answer(undefined, "completed", [ASK]), { totalTimeoutMs: 40, delayMs: 120 });
    const error = await rejection(() => t.provider.generate(request));
    expect(t.posts()).toBe(1);
    expect((error as { name?: string } | undefined)?.name).toBe("TimeoutError");
  });

  it("pin: with ample time rounds proceed", async () => {
    const t = harness(() => answer(undefined, "completed", [ASK]), { totalTimeoutMs: 5000, delayMs: 5 });
    await t.provider.generate(request);
    expect(t.posts()).toBe(2);
  });
});
