import { describe, expect, it } from "vitest";
import { createOmega } from "./framework.js";
import { createProviderFromModel } from "./models.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { ContentPart, ModelRequest } from "./types.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64").toString("base64");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF").toString("base64");
const WAV = Buffer.from("RIFF....WAVEfmt ").toString("base64");

const mixed: ContentPart[] = [
  { type: "text", text: "first" },
  { type: "image", data: PNG, mimeType: "image/png" },
  { type: "file", data: PDF, mimeType: "application/pdf", filename: "doc.pdf" },
  { type: "text", text: "last" }
] as never;

/** Sends `parts` through the vendor route and returns the JSON body that went on the wire. */
async function wireBody(model: string, parts: ContentPart[], env: Record<string, string> = {}): Promise<any> {
  let body: any;
  const fetch = (async (_u: unknown, init?: { body?: unknown }) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ error: { message: "stop" } }), { status: 400 });
  }) as unknown as typeof globalThis.fetch;
  const provider = createProviderFromModel(model, { env: { OPENAI_API_KEY: "k", GROQ_API_KEY: "k", ANTHROPIC_API_KEY: "k", ...env }, fetch });
  const request = { agent: { id: "a", name: "a", instructions: "x", model }, messages: [{ role: "user", content: parts }], tools: [] } as unknown as ModelRequest;
  await provider.generate(request).catch(() => undefined);
  return body;
}

describe("messages and multimodal: what each vendor route puts on the wire", () => {
  it("OpenAI: text, image, file, text arrive in that order as input_text, input_image, input_file, input_text", async () => {
    const body = await wireBody("openai:gpt-5.4-nano", mixed);
    const content = body.input.at(-1).content as Array<Record<string, any>>;
    expect(content.map((c) => c.type)).toEqual(["input_text", "input_image", "input_file", "input_text"]);
    expect(content[1]!.image_url).toBe(`data:image/png;base64,${PNG}`);
    expect(content[2]).toMatchObject({ filename: "doc.pdf", file_data: `data:application/pdf;base64,${PDF}` });
    expect([content[0]!.text, content[3]!.text]).toEqual(["first", "last"]);
  });

  it("OpenAI: a file by URL is sent as file_url, a data file with no filename still gets one", async () => {
    const body = await wireBody("openai:gpt-5.4-nano", [
      { type: "file", url: "https://x.test/a.pdf", mimeType: "application/pdf" },
      { type: "file", data: PDF, mimeType: "application/pdf" }
    ] as never);
    const content = body.input.at(-1).content as Array<Record<string, any>>;
    expect(content[0]).toMatchObject({ type: "input_file", file_url: "https://x.test/a.pdf" });
    expect(typeof content[1]!.filename).toBe("string");
    expect(content[1]!.filename.length).toBeGreaterThan(0);
  });

  it("Anthropic: the PDF becomes a base64 document block between the image and the closing text", async () => {
    const body = await wireBody("anthropic:claude-haiku-4-5", mixed);
    const content = body.messages.at(-1).content as Array<Record<string, any>>;
    expect(content.map((c) => c.type)).toEqual(["text", "image", "document", "text"]);
    expect(content[2]).toMatchObject({ source: { type: "base64", media_type: "application/pdf", data: PDF }, title: "doc.pdf" });
  });

  it("Anthropic: a text file is sent as its decoded text, any other file type is refused with a message naming the type", async () => {
    const text = await wireBody("anthropic:claude-haiku-4-5", [{ type: "file", data: Buffer.from("plain words").toString("base64"), mimeType: "text/plain" }] as never);
    expect(text.messages.at(-1).content[0]).toMatchObject({ type: "document", source: { type: "text", data: "plain words" } });
    const provider = createProviderFromModel("anthropic:claude-haiku-4-5", { env: { ANTHROPIC_API_KEY: "k" }, fetch: (async () => new Response("{}", { status: 400 })) as never });
    const request = { agent: { id: "a", name: "a", instructions: "x", model: "m" }, messages: [{ role: "user", content: [{ type: "file", data: PNG, mimeType: "image/png" }] }], tools: [] } as never;
    await expect(provider.generate(request)).rejects.toThrow(/image\/png/);
  });

  it("a Chat Completions vendor sends the image as image_url and never puts file bytes on the wire", async () => {
    const body = await wireBody("groq:some-model", mixed);
    const content = body.messages.at(-1).content as Array<Record<string, any>>;
    expect(content.map((c) => c.type)).toEqual(["text", "image_url", "text", "text"]);
    expect(content[1]!.image_url.url).toBe(`data:image/png;base64,${PNG}`);
    expect(JSON.stringify(body)).not.toContain(PDF);
  });
});

describe("messages and multimodal: admission through the agent loop", () => {
  const app = (supports: Array<"text" | "image" | "audio" | "video" | "file">) => {
    const model = scriptedModel({ turns: ["ok"], supports });
    return { model, omega: createOmega({ providers: [model], agents: [{ id: "a", name: "a", instructions: "x", model: model.id }], defaultAgent: "a" }) };
  };

  it("a model that supports every kind receives the parts unchanged, in order, with their bytes", async () => {
    const { model, omega } = app(["text", "image", "audio", "file"]);
    const parts = [...mixed, { type: "audio", data: WAV, mimeType: "audio/wav" }] as never;
    await omega.run(parts);
    const sent = model.requests[0]!.messages.at(-1)!.content as ContentPart[];
    expect(sent.map((p) => p.type)).toEqual(["text", "image", "file", "text", "audio"]);
    expect((sent[1] as { data?: string }).data).toBe(PNG);
    expect((sent[2] as { data?: string; filename?: string })).toMatchObject({ data: PDF, filename: "doc.pdf" });
    expect((sent[4] as { data?: string }).data).toBe(WAV);
  });

  it.each([
    ["audio", { type: "audio", data: WAV, mimeType: "audio/wav" }, ["text", "image", "file"]],
    ["file", { type: "file", data: PDF, mimeType: "application/pdf" }, ["text", "image", "audio"]],
    ["image", { type: "image", data: PNG, mimeType: "image/png" }, ["text", "audio", "file"]],
    ["video", { type: "video", url: "https://x.test/v.mp4", mimeType: "video/mp4" }, ["text", "image", "audio", "file"]]
  ])("fails closed on %s input for a model that does not support it, before any model call", async (kind, part, supports) => {
    const { model, omega } = app(supports as never);
    await expect(omega.run([{ type: "text", text: "see" }, part] as never)).rejects.toThrow(new RegExp(kind, "i"));
    expect(model.calls).toBe(0);
  });

  it("property: any mix of text and image parts reaches the model in the same order and count", async () => {
    let s = 99;
    const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    for (let i = 0; i < 40; i += 1) {
      const { model, omega } = app(["text", "image"]);
      const n = 1 + Math.floor(rand() * 8);
      const parts = Array.from({ length: n }, (_, k) => (rand() < 0.5 ? { type: "text", text: `t${k}` } : { type: "image", data: PNG, mimeType: "image/png" }));
      if (!parts.some((p) => p.type === "text")) parts.push({ type: "text", text: "q" });
      await omega.run(parts as never);
      const sent = model.requests[0]!.messages.at(-1)!.content as Array<{ type: string; text?: string }>;
      expect(sent.map((p) => p.type)).toEqual(parts.map((p) => p.type));
      expect(sent.filter((p) => p.type === "text").map((p) => p.text)).toEqual(parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text));
    }
  });
});
