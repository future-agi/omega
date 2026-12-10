import { describe, expect, it } from "vitest";
import { StructuredResponsesProvider, type ModelRequest } from "./index.js";

// A deny names the hosted tool it means: web_search matches only the web_search entries, file_search only file_search,
// code_interpreter only code_interpreter.
const BODY = { id: "r", object: "response", status: "completed", model: "gpt-5", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
const request = (deny: readonly string[]): ModelRequest => ({
  agent: { id: "tester", name: "tester", instructions: "x", model: "gpt-5", deniedTools: deny },
  messages: [{ role: "user", content: "go" }], tools: [], modalities: ["text"]
} as unknown as ModelRequest);

async function toolTypes(deny: readonly string[]): Promise<string[]> {
  const sent: any[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return Response.json(BODY); }) as unknown as typeof fetch;
  const provider = new StructuredResponsesProvider({
    id: "responses", model: "gpt-5", baseUrl: "https://api.openai.com/v1", apiKey: "k", fetch: fetchImpl,
    hostedTools: { webSearch: true, fileSearch: { vectorStoreIds: ["vs_test"] }, codeInterpreter: true }
  } as never);
  await provider.generate(request(deny));
  expect(sent).toHaveLength(1);
  return (sent[0].tools ?? []).map((tool: { type: string }) => tool.type);
}

describe("deniedTools on hosted Responses tools", () => {
  it("web_search removes only the web_search entries and keeps file_search and code_interpreter", async () => {
    const types = await toolTypes(["web_search"]);
    expect(types.some(type => type.startsWith("web_search"))).toBe(false);
    expect(types).toContain("file_search");
    expect(types).toContain("code_interpreter");
  });
  it("file_search removes only file_search", async () => {
    const types = await toolTypes(["file_search"]);
    expect(types).not.toContain("file_search");
    expect(types.some(type => type.startsWith("web_search"))).toBe(true);
    expect(types).toContain("code_interpreter");
  });
  it("code_interpreter removes only code_interpreter", async () => {
    const types = await toolTypes(["code_interpreter"]);
    expect(types).not.toContain("code_interpreter");
    expect(types).toContain("file_search");
    expect(types.some(type => type.startsWith("web_search"))).toBe(true);
  });
});
