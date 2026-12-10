import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, type ContentPart, type Message, type ModelRequest } from "./index.js";
import {
  carryProviderRequestMask, deriveProviderMessage, maskModelRequestForProvider, maskModelRequestSecrets,
  registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests
} from "./provider-secret-mask.js";

// Synthetic fixtures and an injected fetch only; never collect the host's credential environment.
const SECRET = "cov2-known-credential-value-7f3a9c41";
let savedEnvironment: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnvironment = process.env;
  process.env = Object.create(null) as NodeJS.ProcessEnv;
  resetKnownSecretValuesSourcesForTests();
  registerKnownSecretValuesSource(() => ({ values: [SECRET], complete: true }));
});
afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
  process.env = savedEnvironment;
});

function anthropic() {
  const reply = { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
  const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } }));
  const provider = new AnthropicMessagesProvider({
    id: "cov2", model: "test", authMode: "apiKey", token: () => "synthetic-auth-placeholder",
    fetch: fetch as unknown as typeof globalThis.fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}
  });
  const raw = () => String(fetch.mock.calls[0]![1]!.body);
  return { provider, fetch, raw, body: () => JSON.parse(raw()) as { messages: { content: unknown }[] } };
}
const request = (messages: Message[]): ModelRequest => ({ agent: { id: "a", name: "A", instructions: "x", model: "test" }, messages, modalities: ["text", "file"], tools: [] });
const hit = (fields: { source?: string; title?: string; texts?: string[] } = {}) => ({
  type: "search_result" as const,
  source: fields.source ?? "https://kb.example.invalid/refunds",
  title: fields.title ?? "Refunds",
  content: (fields.texts ?? ["Paid in 14 days."]).map((text) => ({ type: "text" as const, text }))
});
const toolTurn = (content: ContentPart[]): Message[] => [
  { role: "user", content: "look it up" },
  { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "kb", arguments: {} }] },
  { role: "tool", name: "kb", toolCallId: "c1", content }
];
function toolResultBlocks(body: { messages: { content: unknown }[] }): Record<string, unknown>[] {
  const result = (body.messages[2]!.content as { type: string; content: Record<string, unknown>[] }[])[0]!;
  expect(result.type).toBe("tool_result");
  return result.content;
}

describe("COV-2: a known credential inside a search_result tool-result part is masked on the Anthropic Messages wire", () => {
  it("COV2-R1 masks the secret in content[0].text", async () => {
    const t = anthropic();
    await t.provider.generate(request(toolTurn([hit({ texts: [`token is ${SECRET} here`] })])));
    expect(t.raw()).not.toContain(SECRET);
    expect(toolResultBlocks(t.body())[0]).toMatchObject({ type: "search_result", content: [{ type: "text", text: "token is [redacted] here" }] });
  });

  it("COV2-R2 masks the secret in source", async () => {
    const t = anthropic();
    await t.provider.generate(request(toolTurn([hit({ source: `https://kb.example.invalid/doc?key=${SECRET}` })])));
    expect(t.raw()).not.toContain(SECRET);
    expect(toolResultBlocks(t.body())[0]).toMatchObject({ type: "search_result", source: "https://kb.example.invalid/doc?key=[redacted]" });
  });

  it("COV2-R3 masks the secret in title", async () => {
    const t = anthropic();
    await t.provider.generate(request(toolTurn([hit({ title: `Notes ${SECRET}` })])));
    expect(t.raw()).not.toContain(SECRET);
    expect(toolResultBlocks(t.body())[0]).toMatchObject({ type: "search_result", title: "Notes [redacted]" });
  });

  it("COV2-R4 masks the secret in a later content block, leaving the clean block unchanged", async () => {
    const t = anthropic();
    await t.provider.generate(request(toolTurn([hit({ texts: ["clean first block", `second ${SECRET}`] })])));
    expect(t.raw()).not.toContain(SECRET);
    expect(toolResultBlocks(t.body())[0]!.content).toEqual([{ type: "text", text: "clean first block" }, { type: "text", text: "second [redacted]" }]);
  });

  it("COV2-R5 masks the secret in a file part's document context inside a derived protected message", async () => {
    // The memory selector sends hook-built messages through deriveProviderMessage: role user, protected origin.
    const t = anthropic();
    const base = request([]);
    const origin = maskModelRequestForProvider(base);
    const file: ContentPart = { type: "file", mimeType: "application/pdf", data: "JVBERg==", filename: "a.pdf", context: `context ${SECRET}` };
    const sent = carryProviderRequestMask(origin, { ...base, messages: [deriveProviderMessage(origin, { role: "user", content: [file] })] });
    await t.provider.generate(sent);
    expect(t.raw()).not.toContain(SECRET);
    expect((t.body().messages[0]!.content as Record<string, unknown>[])[0]).toMatchObject({ type: "document", context: "context [redacted]" });
  });

  it("COV2-R6 the leaf mask covers every search_result string and keeps clean blocks by identity", () => {
    const clean = { type: "text" as const, text: "clean block" };
    const part = { ...hit({ source: `s-${SECRET}`, title: `t-${SECRET}` }), content: [clean, { type: "text" as const, text: `b-${SECRET}` }] };
    const masked = maskModelRequestSecrets(request(toolTurn([part])));
    const out = (masked.messages[2]!.content as ContentPart[])[0] as typeof part;
    expect(out).toEqual({ type: "search_result", source: "s-[redacted]", title: "t-[redacted]", content: [clean, { type: "text", text: "b-[redacted]" }] });
    expect(out.content[0]).toBe(clean);
  });
});

describe("COV-2 controls (pass at BASE)", () => {
  it("COV2-C1 control: the same secret in a text tool-result part is masked", async () => {
    const t = anthropic();
    await t.provider.generate(request(toolTurn([{ type: "text", text: `token is ${SECRET} here` }, hit()])));
    expect(t.raw()).not.toContain(SECRET);
    expect(toolResultBlocks(t.body())[0]).toEqual({ type: "text", text: "token is [redacted] here" });
  });

  it("COV2-C2 control: a search_result with no secret is sent byte-identical", async () => {
    const t = anthropic();
    const part = hit({ texts: ["Paid in 14 days.", "Refunds go to the card."] });
    await t.provider.generate(request(toolTurn([part])));
    expect(JSON.stringify(toolResultBlocks(t.body())[0]))
      .toBe(JSON.stringify({ type: "search_result", source: part.source, title: part.title, content: part.content, citations: { enabled: true } }));
  });

  it("COV2-C3 control: a request whose search_result holds no secret comes back as the same object", () => {
    const part = hit();
    const original = request(toolTurn([part]));
    const masked = maskModelRequestSecrets(original);
    expect(masked).toBe(original);
    expect((masked.messages[2]!.content as ContentPart[])[0]).toBe(part);
  });

  it("COV2-C4 control: a search_result in genuine user content is not changed", async () => {
    const t = anthropic();
    await t.provider.generate(request([{ role: "user", content: [hit({ title: `Mine ${SECRET}` })] }]));
    expect((t.body().messages[0]!.content as Record<string, unknown>[])[0]).toMatchObject({ type: "search_result", title: `Mine ${SECRET}` });
  });
});
