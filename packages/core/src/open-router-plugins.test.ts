import { describe, expect, it, vi } from "vitest";
import * as models from "./models.js";
import { withModelRequestOptionScope } from "./model-request-option-snapshot.js";
import type { JsonObject, ModelRequest } from "./types.js";

const endpoint = "https://openrouter.ai/api/v1";
const request: ModelRequest = {
  agent: { id: "plugins-test", name: "Plugins test", instructions: "Reply briefly.", model: "openrouter:test" },
  messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"]
};
function setup(openRouter?: unknown, baseUrl = endpoint, token = vi.fn(() => "fixture")) {
  const bodies: JsonObject[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as JsonObject;
    bodies.push(body);
    const chunk = { choices: [{ index: 0, message: { content: "Hello" }, delta: { content: "Hello" }, finish_reason: "stop" }] };
    return body.stream ? new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
      : new Response(JSON.stringify(chunk));
  });
  const options = { id: "openrouter:test", model: "test", baseUrl, fetch, token, openRouter };
  const provider = new models.ChatCompletionsCompatibleProvider(options as ConstructorParameters<typeof models.ChatCompletionsCompatibleProvider>[0]);
  return { provider, bodies, fetch, token };
}
async function stream(provider: ReturnType<typeof setup>["provider"], input = request) {
  for await (const event of provider.stream(input)) if (event.kind === "model.stream.completed") return event.response;
  throw new Error("Missing completion");
}

describe("OpenRouter plugins", () => {
  it("serializes the documented plugins and PDF engines at root", async () => {
    const plugins = [
      { id: "context-compression", engine: "middle-out" }, { id: "response-healing" },
      ...["cloudflare-ai", "mistral-ocr", "native"].map((engine) => ({ id: "file-parser", pdf: { engine } }))
    ];
    const s = setup({ plugins });
    await s.provider.generate(request);
    expect(s.bodies[0]?.plugins).toEqual(plugins);
    expect(s.bodies[0]).not.toHaveProperty("transforms");
    expect(s.bodies[0]).not.toHaveProperty("extra_body");
  });
  it("preserves enabled false for every supported plugin", async () => {
    const plugins = ["context-compression", "file-parser", "response-healing"].map((id) => ({ id, enabled: false }));
    const s = setup({ plugins }, `${endpoint}/`);
    await s.provider.generate(request);
    expect(s.bodies[0]?.plugins).toEqual(plugins);
  });
  it("sends equal plugin bodies in generate and stream", async () => {
    const plugins = [{ id: "file-parser", pdf: { engine: "native" } }, { id: "response-healing", enabled: true }];
    const s = setup({ plugins });
    await s.provider.generate(request);
    await stream(s.provider);
    expect(s.bodies[0]?.plugins).toEqual(plugins);
    const { stream: streaming, stream_options: streamOptions, ...body } = s.bodies[1]!;
    expect(streaming).toBe(true);
    expect(streamOptions).toEqual({ include_usage: true });
    expect(body).toEqual(s.bodies[0]);
  });
  it("rejects unknown IDs fields and malformed plugins before auth or fetch", async () => {
    for (const plugins of [null, {}, [null], [{ id: "web" }], [{ id: "unknown-private-value" }],
      [{ id: "response-healing", surprise: "private-value" }], [{ id: "context-compression", pdf: {} }],
      [{ id: "context-compression", engine: "other" }], [{ id: "response-healing", enabled: 1 }],
      [{ id: "file-parser", pdf: { engine: "pdf-text" } }], [{ id: "file-parser", pdf: { surprise: true } }],
      [{ id: "file-parser", pdf: null }]]) {
      const s = setup({ plugins });
      await expect(s.provider.generate(request)).rejects.toThrow(/openRouter\.plugins/);
      await expect(stream(s.provider)).rejects.toThrow(/openRouter\.plugins/);
      expect(s.token).not.toHaveBeenCalled();
      expect(s.fetch).not.toHaveBeenCalled();
    }
    await expect(setup({ plugins: [{ id: "unknown-private-value" }] }).provider.generate(request))
      .rejects.not.toThrow("unknown-private-value");
  });
  it("ignores inherited plugin and nested PDF fields", async () => {
    const pdf = Object.create({ engine: "invalid", surprise: true }) as object;
    const plugin = Object.assign(Object.create({ enabled: "invalid", surprise: true }), { id: "file-parser", pdf });
    const s = setup({ plugins: [plugin] });
    await s.provider.generate(request);
    expect(s.bodies[0]?.plugins).toEqual([{ id: "file-parser", pdf: {} }]);
    const inheritedId = setup({ plugins: [Object.create({ id: "response-healing" })] });
    await expect(inheritedId.provider.generate(request)).rejects.toThrow(/openRouter\.plugins/);
    expect(inheritedId.fetch).not.toHaveBeenCalled();
  });
  it("snapshots plugins before authentication and budget reservation mutation", async () => {
    const options = { plugins: [{ id: "file-parser", pdf: { engine: "native" } }] };
    const token = vi.fn(() => { options.plugins[0]!.pdf.engine = "cloudflare-ai"; return "fixture"; });
    const s = setup(options, endpoint, token);
    const scoped = withModelRequestOptionScope(request);
    s.provider.hardBudget.estimateInputTokens(scoped);
    options.plugins[0]!.pdf.engine = "mistral-ocr";
    await s.provider.generate(scoped);
    expect(s.bodies[0]?.plugins).toEqual([{ id: "file-parser", pdf: { engine: "native" } }]);
  });
  it("CONTROL: ignores plugins on every non-exact endpoint", async () => {
    for (const url of ["https://compatible.example/v1", `${endpoint}/other`, "https://openrouter.ai.example/api/v1"]) {
      const s = setup({ plugins: [{ id: "unknown" }] }, url);
      await s.provider.generate(request);
      await stream(s.provider);
      for (const body of s.bodies) expect(body).not.toHaveProperty("plugins");
    }
  });
  it("CONTROL: omitted and inherited plugin options leave the body unchanged", async () => {
    const s = setup();
    const inherited = setup(Object.create({ plugins: [{ id: "unknown" }] }));
    await s.provider.generate(request);
    await inherited.provider.generate(request);
    expect(s.bodies[0]).not.toHaveProperty("plugins");
    expect(inherited.bodies[0]).toEqual(s.bodies[0]);
  });
});
