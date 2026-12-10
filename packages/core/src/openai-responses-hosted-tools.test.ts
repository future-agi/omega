import { describe, expect, it, vi } from "vitest";
import {
  StructuredResponsesProvider,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type StructuredResponsesOptions
} from "./index.js";

// OpenAI's hosted web search on the Responses API (guide "Web search",
// https://developers.openai.com/api/docs/guides/tools-web-search): `tools: [{ type: "web_search", filters,
// user_location, search_context_size, external_web_access }]`. The output holds a `web_search_call` item (id,
// status, action) and a `message` whose `url_citation` annotations carry url and title.

const SEARCH_CALL = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "omega news" } };
const MESSAGE = {
  type: "message", id: "msg_1", role: "assistant", status: "completed",
  content: [{
    type: "output_text", text: "Omega shipped.",
    annotations: [
      { type: "url_citation", start_index: 0, end_index: 5, url: "https://example.test/a", title: "Page A" },
      { type: "url_citation", start_index: 6, end_index: 12, url: "https://example.test/a", title: "Page A" },
      { type: "url_citation", start_index: 6, end_index: 12, url: "https://example.test/b", title: "Page B" }
    ]
  }]
};
const TURN: Record<string, unknown>[] = [SEARCH_CALL, MESSAGE];
const PLAIN: Record<string, unknown>[] = [{ ...MESSAGE, content: [{ type: "output_text", text: "Hi.", annotations: [] }] }];

const WEB = { webSearch: { filters: { allowed_domains: ["example.test"] }, search_context_size: "low" } };
const WEB_TOOL = { type: "web_search", filters: { allowed_domains: ["example.test"] }, search_context_size: "low" };

function request(messages?: Message[]): ModelRequest {
  return {
    agent: { id: "web", name: "Web", instructions: "Answer with sources.", model: "test" },
    messages: messages ?? [{ role: "user", content: "What shipped?" }],
    modalities: ["text"]
  };
}

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function turnEvents(output: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    { type: "response.created", response: { id: "resp_1", model: "test", status: "in_progress", output: [] } }
  ];
  output.forEach((item, index) => {
    events.push({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress" } });
    if (item.type === "message") {
      events.push({ type: "response.output_text.delta", output_index: index, item_id: item.id, content_index: 0, delta: "Omega shipped." });
    }
    events.push({ type: "response.output_item.done", output_index: index, item });
  });
  events.push({
    type: "response.completed",
    response: { id: "resp_1", model: "test", status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
  });
  return events;
}

function responses(options: Partial<StructuredResponsesOptions> = {}, output: Record<string, unknown>[] = TURN) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) return sse(turnEvents(output));
    return Response.json({
      id: "resp_1", object: "response", model: "test", status: "completed", output,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    });
  });
  const provider = new StructuredResponsesProvider({ id: "test", model: "test", baseUrl: "https://fixture.invalid/v1", fetch, ...options });
  return { provider, bodies };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input) as AsyncIterable<ModelStreamEvent>) {
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return response!;
}

const withHosted = (hostedTools: unknown = WEB) => ({ hostedTools } as unknown as Partial<StructuredResponsesOptions>);
const assistantOf = (response: ModelResponse): Message => ({
  role: "assistant", content: response.content, ...(response.metadata !== undefined ? { metadata: response.metadata } : {})
} as Message);

describe("OpenAI Responses hosted web search", () => {
  it("sends the web_search tool with the fields as the API names them", async () => {
    const { provider, bodies } = responses(withHosted({
      webSearch: {
        filters: { allowed_domains: ["example.test"], blocked_domains: ["bad.test"] },
        user_location: { type: "approximate", country: "GB", city: "London", region: "London", timezone: "Europe/London" },
        search_context_size: "high",
        external_web_access: false
      }
    }));
    await provider.generate(request());
    expect(bodies[0]!.tools).toEqual([{
      type: "web_search",
      filters: { allowed_domains: ["example.test"], blocked_domains: ["bad.test"] },
      user_location: { type: "approximate", country: "GB", city: "London", region: "London", timezone: "Europe/London" },
      search_context_size: "high",
      external_web_access: false
    }]);
  });

  it("`webSearch: true` sends the bare tool, after the function tools", async () => {
    const { provider, bodies } = responses(withHosted({ webSearch: true }));
    await provider.generate({
      ...request(), tools: [{ name: "lookup", description: "Look up.", inputSchema: { type: "object" } }]
    } as ModelRequest);
    const tools = bodies[0]!.tools as Record<string, unknown>[];
    expect(tools.map((entry) => entry.type)).toEqual(["function", "web_search"]);
    expect(tools[1]).toEqual({ type: "web_search" });
  });

  it("(control) with no option the body has no tools", async () => {
    const { provider, bodies } = responses();
    await provider.generate(request());
    expect(bodies[0]).not.toHaveProperty("tools");
    expect(JSON.stringify(bodies[0])).not.toContain("web_search");
  });

  it("rejects an option it cannot send", () => {
    const build = (hostedTools: unknown) => () => responses(withHosted(hostedTools));
    expect(build({ webSearch: { search_context_size: "huge" } })).toThrow(/search_context_size/);
    expect(build({ webSearch: { filters: { allowed_domains: "example.test" } } })).toThrow(/allowed_domains/);
    expect(build({ webSearch: { external_web_access: "no" } })).toThrow(/external_web_access/);
    expect(build({ webSearch: { surprise: 1 } })).toThrow(/surprise/);
    expect(build({ webSearch: "on" })).toThrow(/webSearch/);
    expect(build({ fileSearch: {} })).toThrow(/fileSearch/);
    expect(build("web")).toThrow(/hostedTools/);
  });

  for (const stream of [false, true]) {
    describe(stream ? "stream" : "generate", () => {
      it("reports the call count and cited {url, title} once each, never the annotation text", async () => {
        const { provider } = responses(withHosted());
        const response = await invoke(provider, request(), stream);
        expect(response.content).toBe("Omega shipped.");
        expect(response.metadata).toMatchObject({
          openaiHostedTools: {
            webSearch: {
              calls: 1,
              citations: [{ url: "https://example.test/a", title: "Page A" }, { url: "https://example.test/b", title: "Page B" }]
            }
          }
        });
        expect(JSON.stringify(response.metadata?.openaiHostedTools)).not.toContain("start_index");
      });

      it("sends the kept turn back as the API returned it, search call included", async () => {
        const { provider, bodies } = responses(withHosted());
        const first = await invoke(provider, request(), stream);
        await invoke(provider, request([
          { role: "user", content: "What shipped?" }, assistantOf(first), { role: "user", content: "And before that?" }
        ]), stream);
        const input = bodies[1]!.input as Record<string, unknown>[];
        expect(input.some((item) => item.type === "web_search_call" && item.id === "ws_1")).toBe(true);
        expect(input).toContainEqual(MESSAGE);
        expect(bodies[1]!.tools).toEqual([WEB_TOOL]);
      });

      it("(control) rebuilds the turn from its text when the next request has no web search", async () => {
        const { provider } = responses(withHosted());
        const first = await invoke(provider, request(), stream);
        const plain = responses();
        await invoke(plain.provider, request([
          { role: "user", content: "What shipped?" }, assistantOf(first), { role: "user", content: "Thanks." }
        ]), stream);
        expect(JSON.stringify(plain.bodies[0]!.input)).not.toContain("web_search_call");
        expect(JSON.stringify(plain.bodies[0]!.input)).toContain("Omega shipped.");
      });

      it("(control) a turn that searched nothing keeps no hosted-tool metadata", async () => {
        const { provider } = responses(withHosted(), PLAIN);
        const response = await invoke(provider, request(), stream);
        expect(response.metadata).toBeUndefined();
      });
    });
  }

  it("(control) keeps hosted search results out of the system prompt", async () => {
    const { provider, bodies } = responses(withHosted());
    const first = await provider.generate(request());
    await provider.generate(request([{ role: "user", content: "More?" }, assistantOf(first), { role: "user", content: "Again." }]));
    expect(String(bodies[1]!.instructions ?? "")).not.toContain("example.test");
    expect(String(bodies[1]!.instructions ?? "")).not.toContain("Omega shipped.");
  });

  it("a hard spend budget refuses hosted tools, whose per-call fee no price table holds", () => {
    const { provider } = responses(withHosted());
    expect(() => provider.hardBudget.estimateInputTokens(request())).toThrow(/Hard budgets cannot price OpenAI's hosted tools/);
  });

  it("(control) a hard spend budget estimates as before without hosted tools", () => {
    const { provider } = responses();
    expect(provider.hardBudget.estimateInputTokens(request())).toBeGreaterThan(0);
  });
});
