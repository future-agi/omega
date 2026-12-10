// A content part whose type is not text, image, audio, video, file or event is never sent to a provider as a media or url part.
import { describe, expect, it } from "vitest";
import { createProviderFromModel, StructuredResponsesProvider, type AgentSpec, type ModelRequest } from "./index.js";

const agent: AgentSpec = { id: "a", name: "A", instructions: "x", model: "m", sandbox: { mode: "none" } };
const parts = [{ type: "text", text: "hello" }, { type: "image_url", url: "https://host.example.test/secret.png", image_url: { url: "https://host.example.test/secret.png" } },
  { type: "document", url: "https://host.example.test/doc.pdf" }, { type: "input_file", file_url: "https://host.example.test/f" }];
const request = { agent, messages: [{ role: "user", content: parts }], tools: [], modalities: ["text", "image", "file"] } as unknown as ModelRequest;
// Every content entry that reaches the wire, whatever the converter's shape.
const wireParts = (body: unknown): Array<{ type?: string }> => {
  const out: Array<{ type?: string }> = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    if (typeof record.type === "string") out.push({ type: record.type });
    for (const child of Object.values(record)) walk(child);
  };
  walk(body); return out;
};
const URLS = ["https://host.example.test/secret.png", "https://host.example.test/doc.pdf", "https://host.example.test/f"];
// None of the URLs reaches the provider anywhere in the request body: not as a media part, not under a key, not as text.
const noUrl = (body: unknown) => {
  const json = JSON.stringify(body);
  for (const url of URLS) expect(json).not.toContain(url);
};
const MEDIA = /image|file|audio|video|document|url/i;
const onlyText = (body: unknown) => {
  const types = wireParts(body).map((part) => part.type!);
  expect(types.filter((type) => MEDIA.test(type))).toEqual([]);
  expect(types.some((type) => /text/.test(type))).toBe(true);
};

describe("an unknown content part type is not sent as media", () => {
  it("Chat Completions (a compatible route)", async () => {
    const bodies: unknown[] = [];
    const provider = createProviderFromModel("google:gemini-2.5-flash", { env: { GEMINI_API_KEY: "k" }, fetch: (async (_u: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body))); return Response.json({ choices: [{ message: { content: "ok" } }] });
    }) as typeof fetch });
    await provider.generate(request);
    onlyText(bodies[0]);
  });
  it("Chat Completions keeps the text parts and sends none of the URLs anywhere in the request body", async () => {
    const bodies: Array<{ messages: Array<{ content: unknown }> }> = [];
    const provider = createProviderFromModel("google:gemini-2.5-flash", { env: { GEMINI_API_KEY: "k" }, fetch: (async (_u: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body))); return Response.json({ choices: [{ message: { content: "ok" } }] });
    }) as typeof fetch });
    await provider.generate(request);
    expect(JSON.stringify(bodies[0]!.messages)).toContain("hello");
    noUrl(bodies[0]);
  });
  it("Responses keeps the text parts and sends none of the URLs anywhere in the request body", async () => {
    const bodies: unknown[] = [];
    const provider = new StructuredResponsesProvider({ id: "r", model: "m", baseUrl: "https://example.test/v1", fetch: (async (_u: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ id: "x", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: {} });
    }) as typeof fetch });
    await provider.generate(request);
    onlyText(bodies[0]);
    expect(JSON.stringify(bodies[0])).toContain("hello");
    noUrl(bodies[0]);
  });
});
