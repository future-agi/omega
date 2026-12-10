import { describe, expect, it } from "vitest";
import { createOllamaChatProvider } from "./ollama-chat.js";
import { providerSupportsToolResultMedia } from "./model-provider-media.js";
import type { ModelRequest } from "./types.js";

/**
 * A tool's image (a browser screenshot) on Ollama's native route. Opt in with `toolResultImages`: `"auto"` looks the
 * model up once (`/api/show`, on the first request that offers tools) and bridges for a model listed with vision,
 * `true` bridges without a lookup. The images go on one user message after the tool results (as the Chat
 * Completions bridge does). Unset, nothing is looked up and a tool's image is a text placeholder, as before; a
 * text-only or unknown model gets a placeholder too, never a refusal of the run.
 */
const AGENT = { id: "a", name: "a", instructions: "x", model: "ollama:m" };
const TOOL = { name: "snap", description: "screenshot", inputSchema: { type: "object", properties: {} } };
const PNG = "iVBORw0KGgo=";

function server(capabilities: unknown) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
    if (url.endsWith("/api/show")) return Response.json(capabilities === undefined ? {} : { capabilities });
    return Response.json({ message: { role: "assistant", content: "ok" }, done: true });
  }) as typeof globalThis.fetch;
  return { fetch, calls, chats: () => calls.filter((c) => c.url.endsWith("/api/chat")) };
}

const firstTurn: ModelRequest = { agent: AGENT, messages: [{ role: "user", content: "look" }], tools: [TOOL] } as unknown as ModelRequest;
const afterTools: ModelRequest = {
  agent: AGENT,
  tools: [TOOL],
  messages: [
    { role: "user", content: "look" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "snap", arguments: {} }, { id: "c2", name: "snap", arguments: {} }] },
    { role: "tool", toolCallId: "c1", name: "snap", content: [{ type: "text", text: "shot one" }, { type: "image", data: PNG, mimeType: "image/png" }] },
    { role: "tool", toolCallId: "c2", name: "snap", content: [{ type: "text", text: "shot two" }, { type: "image", data: `${PNG}AA`, mimeType: "image/png" }] }
  ]
} as unknown as ModelRequest;

describe("OllamaChatProvider: tool-result images", () => {
  it("a vision model takes a tool's image once a tool turn has run: images follow the whole tool block on a user turn", async () => {
    const s = server(["completion", "vision", "tools"]);
    const provider = createOllamaChatProvider({ model: "qwen3-vl:4b", fetch: s.fetch, toolResultImages: "auto" });
    expect(provider.toolResultMedia).toBeUndefined(); // unknown before the lookup
    await provider.generate(firstTurn);
    expect(provider.toolResultMedia).toEqual(["image"]);
    expect(providerSupportsToolResultMedia(provider, ["image"])).toBe(true);
    await provider.generate(afterTools);
    const messages = s.chats().at(-1)!.body.messages as Array<{ role: string; content: string; images?: string[] }>;
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
    for (const tool of messages.filter((m) => m.role === "tool")) {
      expect(tool.content).toMatch(/shot (one|two)/);
      expect(tool.content).not.toContain(PNG);
      expect(tool.images).toBeUndefined();
    }
    expect(messages.at(-1)!.images).toEqual([PNG, `${PNG}AA`]);
    expect(s.calls.filter((c) => c.url.endsWith("/api/show"))).toHaveLength(1);
  });

  it("the stream route bridges the same way", async () => {
    const s = server(["completion", "vision", "tools"]);
    const provider = createOllamaChatProvider({ model: "qwen3-vl:4b", fetch: s.fetch, toolResultImages: "auto" });
    await provider.generate(firstTurn);
    try {
      for await (const _ of provider.stream(afterTools)) { /* drain */ }
    } catch {
      // the fake server answers JSON, not NDJSON; only the request body matters here
    }
    const messages = s.chats().at(-1)!.body.messages as Array<{ role: string; images?: string[] }>;
    expect(messages.at(-1)).toMatchObject({ role: "user", images: [PNG, `${PNG}AA`] });
  });

  it("a text-only model declares no tool-result images and gets a placeholder, not a refusal", async () => {
    const s = server(["completion", "tools"]);
    const provider = createOllamaChatProvider({ model: "qwen2.5:3b", fetch: s.fetch, toolResultImages: "auto" });
    await provider.generate(firstTurn);
    expect(provider.toolResultMedia).toBeUndefined();
    await expect(provider.generate(afterTools)).resolves.toMatchObject({ content: "ok" });
    const messages = s.chats().at(-1)!.body.messages as Array<{ role: string; content: string; images?: string[] }>;
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(messages.some((m) => m.images !== undefined)).toBe(false);
    expect(JSON.stringify(messages)).not.toContain(PNG);
  });

  it("a server that lists no capabilities (an older Ollama) counts as no vision for tool results", async () => {
    const s = server(undefined);
    const provider = createOllamaChatProvider({ model: "m", fetch: s.fetch, toolResultImages: "auto" });
    await provider.generate(firstTurn);
    expect(provider.toolResultMedia).toBeUndefined();
  });

  it("unset, a tool request never asks /api/show and a tool's image stays a placeholder (the earlier behaviour)", async () => {
    const s = server(["completion", "vision", "tools"]);
    const provider = createOllamaChatProvider({ model: "qwen3-vl:4b", fetch: s.fetch });
    await provider.generate(firstTurn);
    await provider.generate(afterTools);
    expect(s.calls.map((c) => c.url.replace(/^.*\/api/, "/api"))).toEqual(["/api/chat", "/api/chat"]);
    expect(provider.toolResultMedia).toBeUndefined();
    expect(JSON.stringify(s.chats().at(-1)!.body)).not.toContain(PNG);
  });

  it("true bridges a tool's image with no lookup at all", async () => {
    const s = server(["completion"]);
    const provider = createOllamaChatProvider({ model: "llava", fetch: s.fetch, toolResultImages: true });
    expect(provider.toolResultMedia).toEqual(["image"]);
    await provider.generate(afterTools);
    expect(s.calls.map((c) => c.url.replace(/^.*\/api/, "/api"))).toEqual(["/api/chat"]);
    const messages = s.chats().at(-1)!.body.messages as Array<{ role: string; images?: string[] }>;
    expect(messages.at(-1)).toMatchObject({ role: "user", images: [PNG, `${PNG}AA`] });
  });

  it("a user's own image on a text-only model is still refused before /api/chat", async () => {
    const s = server(["completion", "tools"]);
    const provider = createOllamaChatProvider({ model: "qwen2.5:3b", fetch: s.fetch });
    const withImage = { agent: AGENT, tools: [], messages: [{ role: "user", content: [{ type: "image", data: PNG, mimeType: "image/png" }] }] } as unknown as ModelRequest;
    await expect(provider.generate(withImage)).rejects.toThrow(/does not support required modalities: image/);
    expect(s.chats()).toHaveLength(0);
  });

  it("a request with no tools and no image never asks /api/show", async () => {
    const s = server(["completion", "vision"]);
    await createOllamaChatProvider({ model: "m", fetch: s.fetch }).generate({ agent: AGENT, messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest);
    expect(s.calls.map((c) => c.url.replace(/^.*\/api/, "/api"))).toEqual(["/api/chat"]);
  });
});
