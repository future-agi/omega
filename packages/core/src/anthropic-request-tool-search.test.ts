import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest, type ModelToolSchema } from "./index.js";

// `ModelRequest.toolSearch` asks for tool search on one request where the route is not Anthropic's API and the provider
// sets neither `toolSearch` nor `toolChoiceControls`: it is honoured on a model that supports tool search, ignored with
// `toolSearch: false` on the provider, and changes nothing for a request with no deferred tool.

const tools: ModelToolSchema[] = [
  { name: "shell", description: "Run.", inputSchema: { type: "object", properties: {} } },
  { name: "rare_tool", description: "Rare.", inputSchema: { type: "object", properties: {} }, deferLoading: true }
];

async function wire(options: Record<string, unknown>, request: Record<string, unknown>, list = tools): Promise<Record<string, unknown>[]> {
  let body: Record<string, unknown> | undefined;
  const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ id: "m", model: "m", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const provider = new AnthropicMessagesProvider({ id: "relay", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "unused", baseUrl: "https://relay.example.test/v1", fetch, ...options } as AnthropicMessagesOptions);
  await provider.generate({ agent: { id: "a", name: "A", instructions: "Help.", model: "test" }, messages: [{ role: "user", content: "go" }], modalities: ["text"], tools: list, ...request } as ModelRequest);
  return body!.tools as Record<string, unknown>[];
}
const hasSearch = (entries: Record<string, unknown>[]) => entries.some((entry) => String(entry.type ?? "").startsWith("tool_search_tool_"));
const deferred = (entries: Record<string, unknown>[]) => entries.filter((entry) => entry.defer_loading === true).map((entry) => entry.name);

describe("ModelRequest.toolSearch", () => {
  it("on a relay route with no provider setting, the request asks and the deferred tool is searched", async () => {
    const entries = await wire({}, { toolSearch: "regex" });
    expect(hasSearch(entries)).toBe(true);
    expect(deferred(entries)).toEqual(["rare_tool"]);
  });
  it("without the request field the relay route sends a plain tool, as before", async () => {
    const entries = await wire({}, {});
    expect(hasSearch(entries)).toBe(false);
    expect(deferred(entries)).toEqual([]);
  });
  it("a model without tool search ignores the request field", async () => {
    const entries = await wire({ model: "claude-3-5-haiku-20241022" }, { toolSearch: "regex" });
    expect(hasSearch(entries)).toBe(false);
    expect(deferred(entries)).toEqual([]);
  });
  it("toolSearch: false on the provider wins over the request", async () => {
    expect(hasSearch(await wire({ toolSearch: false }, { toolSearch: "regex" }))).toBe(false);
  });
  it("a request with no deferred tool is unchanged", async () => {
    const plain = await wire({}, { toolSearch: "regex" }, [tools[0]!]);
    expect(hasSearch(plain)).toBe(false);
  });
  it("an unknown value is ignored, and the request can pick bm25", async () => {
    expect(hasSearch(await wire({}, { toolSearch: "nope" }))).toBe(false);
    expect((await wire({}, { toolSearch: "bm25" })).some((entry) => entry.name === "tool_search_tool_bm25")).toBe(true);
  });
});
