import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import * as models from "./models.js";
import type { ContentPart, JsonObject, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// OpenRouter image generation through chat completions (https://openrouter.ai/docs/features/multimodal/image-generation):
// the request sets `modalities: ["image", "text"]` and optionally `image_config`; the reply's `message.images[]` carries
// `{ type: "image_url", image_url: { url: "data:image/png;base64,..." } }`. The option is `openRouter.imageOutput`.

const requestedModel = "google/gemini-2.5-flash-image";
const baseUrl = "https://openrouter.ai/api/v1";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////";
const image = (url: string) => ({ type: "image_url", image_url: { url } });

function request(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "image-output", name: "Image output", instructions: "Draw.", model: `openrouter:${requestedModel}` },
    messages: [{ role: "user", content: "Draw a pixel." }],
    tools: [],
    modalities: ["text"],
    ...extra
  };
}

function nonStream(message: JsonObject) {
  return JSON.stringify({ id: "c1", model: requestedModel, usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }, choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: "stop" }] });
}

function sse(chunks: JsonObject[]) {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

function build(reply: string | (() => Response), options: { openRouter?: unknown; baseUrl?: string } = {}) {
  const bodies: JsonObject[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as JsonObject);
    if (typeof reply === "function") return reply();
    return new Response(reply, { headers: { "content-type": reply.startsWith("data:") ? "text/event-stream" : "application/json" } });
  };
  const factoryOptions = { fetch, apiKey: "fixture", env: {}, retry: false, oneKey: false, ...options };
  const provider = models.createProviderFromModel(`openrouter:${requestedModel}`, factoryOptions as Parameters<typeof models.createProviderFromModel>[1]);
  return { provider, bodies };
}

async function streamed(provider: { stream?: (request: ModelRequest) => AsyncIterable<ModelStreamEvent> }, req: ModelRequest): Promise<ModelResponse> {
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(req)) if (event.kind === "model.stream.completed") response = event.response;
  return response!;
}

const parts = (response: ModelResponse): ContentPart[] => (Array.isArray(response.content) ? response.content : []);
const IMAGE_OUTPUT = { imageOutput: { imageConfig: { aspectRatio: "16:9", imageSize: "2K" } } };

describe("openRouter.imageOutput request", () => {
  it("sends modalities image and text, and image_config, as OpenRouter names them", async () => {
    const t = build(nonStream({ content: "ok" }), { openRouter: IMAGE_OUTPUT });
    await t.provider.generate(request());
    expect(t.bodies[0]!.modalities).toEqual(["image", "text"]);
    expect(t.bodies[0]!.image_config).toEqual({ aspect_ratio: "16:9", image_size: "2K" });
  });

  it("takes the modalities the caller names, and sends no image_config without one", async () => {
    const t = build(nonStream({ content: "ok" }), { openRouter: { imageOutput: { modalities: ["image"] } } });
    await t.provider.generate(request());
    expect(t.bodies[0]!.modalities).toEqual(["image"]);
    expect(t.bodies[0]).not.toHaveProperty("image_config");
  });

  it("(control) sends neither field without the option", async () => {
    const t = build(nonStream({ content: "ok" }));
    await t.provider.generate(request());
    expect(t.bodies[0]).not.toHaveProperty("modalities");
    expect(t.bodies[0]).not.toHaveProperty("image_config");
  });

  it("ignores the option off the OpenRouter route", async () => {
    const bodies: JsonObject[] = [];
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as JsonObject);
      return new Response(nonStream({ content: "ok", images: [image(`data:image/png;base64,${PNG}`)] }), { headers: { "content-type": "application/json" } });
    };
    const provider = new models.ChatCompletionsCompatibleProvider({ id: "other", model: "m", baseUrl: "https://fixture.invalid/v1", fetch, openRouter: IMAGE_OUTPUT } as never);
    const response = await provider.generate(request());
    expect(bodies[0]).not.toHaveProperty("modalities");
    expect(bodies[0]).not.toHaveProperty("image_config");
    expect(response.content).toBe("ok");
  });

  it("rejects a value it cannot send", async () => {
    const attempt = (imageOutput: unknown) => build(nonStream({ content: "ok" }), { openRouter: { imageOutput } }).provider.generate(request());
    await expect(attempt({ modalities: [] })).rejects.toThrow(/imageOutput.modalities/);
    await expect(attempt({ modalities: ["audio"] })).rejects.toThrow(/imageOutput.modalities/);
    await expect(attempt({ imageConfig: { aspectRatio: "wide" } })).rejects.toThrow(/aspectRatio/);
    await expect(attempt({ imageConfig: { imageSize: 2 } })).rejects.toThrow(/imageSize/);
    await expect(attempt({ imageConfig: { surprise: 1 } })).rejects.toThrow(/imageConfig contains an unsupported field/);
    await expect(attempt({ surprise: 1 })).rejects.toThrow(/imageOutput contains an unsupported field/);
    await expect(attempt("yes")).rejects.toThrow(/imageOutput/);
  });

  it("a hard spend budget refuses image output, whose price no table holds", () => {
    const t = build(nonStream({ content: "ok" }), { openRouter: IMAGE_OUTPUT });
    expect(() => (t.provider as { hardBudget?: { estimateInputTokens(request: ModelRequest): number } }).hardBudget!.estimateInputTokens(request())).toThrow(/image/i);
  });
});

describe("openRouter.imageOutput response", () => {
  it("returns the images of a reply as image parts, in order, after the text", async () => {
    const t = build(nonStream({ content: "Here you go.", images: [image(`data:image/png;base64,${PNG}`), image(`data:image/jpeg;base64,${JPEG}`)] }), { openRouter: IMAGE_OUTPUT });
    const response = await t.provider.generate(request());
    expect(parts(response)).toEqual([
      { type: "text", text: "Here you go." },
      { type: "image", mimeType: "image/png", data: PNG },
      { type: "image", mimeType: "image/jpeg", data: JPEG }
    ]);
  });

  it("returns image parts alone when the reply has no text", async () => {
    const t = build(nonStream({ content: "", images: [image(`data:image/png;base64,${PNG}`)] }), { openRouter: IMAGE_OUTPUT });
    expect(parts(await t.provider.generate(request()))).toEqual([{ type: "image", mimeType: "image/png", data: PNG }]);
  });

  it("returns the same parts from a stream whose deltas carry images", async () => {
    const reply = sse([
      { id: "c1", model: requestedModel, choices: [{ index: 0, delta: { role: "assistant", content: "Here " } }] },
      { id: "c1", model: requestedModel, choices: [{ index: 0, delta: { content: "you go.", images: [image(`data:image/png;base64,${PNG}`)] } }] },
      { id: "c1", model: requestedModel, choices: [{ index: 0, delta: { images: [image(`data:image/jpeg;base64,${JPEG}`)] }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }
    ]);
    const t = build(reply, { openRouter: IMAGE_OUTPUT });
    expect(parts(await streamed(t.provider, request()))).toEqual([
      { type: "text", text: "Here you go." },
      { type: "image", mimeType: "image/png", data: PNG },
      { type: "image", mimeType: "image/jpeg", data: JPEG }
    ]);
  });

  it("(control) a text-only reply is unchanged: a string, in generate and in stream", async () => {
    const t = build(nonStream({ content: "Just text." }), { openRouter: IMAGE_OUTPUT });
    expect((await t.provider.generate(request())).content).toBe("Just text.");
    const s = build(sse([{ id: "c1", model: requestedModel, choices: [{ index: 0, delta: { content: "Just text." }, finish_reason: "stop" }] }]), { openRouter: IMAGE_OUTPUT });
    expect((await streamed(s.provider, request())).content).toBe("Just text.");
  });

  it("(control) images in a reply are ignored when the option is not set", async () => {
    const t = build(nonStream({ content: "text", images: [image(`data:image/png;base64,${PNG}`)] }));
    expect((await t.provider.generate(request())).content).toBe("text");
  });

  it("refuses an image whose URL is not a base64 image data URL, without fetching it", async () => {
    const Refused = (core as unknown as { ModelImageOutputError?: new (...args: never[]) => Error }).ModelImageOutputError;
    for (const url of ["https://example.invalid/a.png", "file:///etc/passwd", "data:text/html;base64,PGI+", "data:image/png;utf8,abc", "javascript:alert(1)"]) {
      let fetched = 0;
      const bodies: string[] = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        if (String(input).includes("example.invalid") || String(input).startsWith("file:")) fetched += 1;
        bodies.push(String(init?.body));
        return new Response(nonStream({ content: "x", images: [image(url)] }), { headers: { "content-type": "application/json" } });
      };
      const provider = models.createProviderFromModel(`openrouter:${requestedModel}`, { fetch, apiKey: "fixture", env: {}, retry: false, oneKey: false, openRouter: IMAGE_OUTPUT } as never);
      const error = await provider.generate(request()).then(() => undefined, (e: unknown) => e as Error);
      expect(Refused).toBeDefined();
      expect(error).toBeInstanceOf(Refused!);
      expect((error as Error & { code?: string }).code).toBe("OMEGA_MODEL_IMAGE_OUTPUT_REFUSED");
      expect(error!.message).not.toContain(url);
      expect(fetched).toBe(0);
    }
  });

  it("refuses an image over the size cap with a typed error, in generate and in stream", async () => {
    const Refused = (core as unknown as { ModelImageOutputError?: new (...args: never[]) => Error }).ModelImageOutputError;
    const big = `data:image/png;base64,${"A".repeat(30 * 1024 * 1024)}`;
    const g = build(nonStream({ content: "x", images: [image(big)] }), { openRouter: IMAGE_OUTPUT });
    const generated = await g.provider.generate(request()).then(() => undefined, (e: unknown) => e as Error);
    expect(generated).toBeInstanceOf(Refused!);
    expect((generated as Error & { reason?: string }).reason).toBe("too_large");
    const s = build(sse([{ id: "c1", model: requestedModel, choices: [{ index: 0, delta: { images: [image(big)] }, finish_reason: "stop" }] }]), { openRouter: IMAGE_OUTPUT });
    const stream = await streamed(s.provider, request()).then(() => undefined, (e: unknown) => e as Error);
    expect(stream).toBeInstanceOf(Refused!);
  });

  it("refuses a reply with more images than the limit", async () => {
    const Refused = (core as unknown as { ModelImageOutputError?: new (...args: never[]) => Error }).ModelImageOutputError;
    const t = build(nonStream({ content: "x", images: Array.from({ length: 9 }, () => image(`data:image/png;base64,${PNG}`)) }), { openRouter: IMAGE_OUTPUT });
    const error = await t.provider.generate(request()).then(() => undefined, (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Refused!);
    expect((error as Error & { reason?: string }).reason).toBe("too_many");
  });
});
