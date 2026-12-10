import { describe, expect, it } from "vitest";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { resolveAudioPathAnnotation } from "./models.js";
import type { ModelRequest } from "./types.js";

/**
 * Audio input on the native Vertex Gemini route: Gemini reads audio, so an `audio` part goes out as `inlineData`
 * (bytes) or `fileData` (a URL) with its MIME type, like images and files, and the provider declares `audio` so
 * the runtime sends it natively rather than as a placeholder.
 */
const sa = { client_email: "svc@proj.iam.gserviceaccount.com", private_key: "unused-with-tokenSource", token_uri: "https://oauth2.test/token" };

function provider(captured: { body?: string }) {
  return createVertexGeminiStreamingProvider({
    serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      captured.body = String(init?.body ?? "");
      return { ok: true, json: async () => ({ candidates: [{ content: { role: "model", parts: [{ text: "heard" }] }, finishReason: "STOP" }] }) };
    }) as unknown as typeof fetch
  });
}

const request = (content: ModelRequest["messages"][number]["content"]): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "sys", model: "vertex:gemini-3.5-flash", tools: [] },
  messages: [{ role: "user", content }],
  tools: [],
  modalities: ["text", "audio"]
} as ModelRequest);

describe("vertex-gemini-stream: audio input", () => {
  it("declares audio, so the runtime treats an audio part as native", () => {
    const p = provider({});
    expect(p.supports).toContain("audio");
    expect(resolveAudioPathAnnotation(p, request([{ type: "audio", data: "UklGRg==", mimeType: "audio/wav" }]))).toBe("native_audio");
  });

  it("sends audio bytes as inlineData with their MIME type, next to the text, in order", async () => {
    const captured: { body?: string } = {};
    await provider(captured).generate(request([
      { type: "text", text: "What word is spoken?" },
      { type: "audio", data: "UklGRiQAAABXQVZF", mimeType: "audio/wav" }
    ]));
    const parts = (JSON.parse(captured.body!) as { contents: Array<{ parts: unknown[] }> }).contents.at(-1)!.parts;
    expect(parts).toEqual([{ text: "What word is spoken?" }, { inlineData: { mimeType: "audio/wav", data: "UklGRiQAAABXQVZF" } }]);
  });

  it("an audio URL goes out as fileData; an audio part with no MIME type defaults to audio/wav", async () => {
    const captured: { body?: string } = {};
    await provider(captured).generate(request([
      { type: "audio", url: "gs://bucket/q.mp3", mimeType: "audio/mpeg" },
      { type: "audio", data: "AAAA" }
    ]));
    const parts = (JSON.parse(captured.body!) as { contents: Array<{ parts: unknown[] }> }).contents.at(-1)!.parts;
    expect(parts).toEqual([
      { fileData: { fileUri: "gs://bucket/q.mp3", mimeType: "audio/mpeg" } },
      { inlineData: { mimeType: "audio/wav", data: "AAAA" } }
    ]);
  });

  it("a video part is not sent as audio: it stays a text placeholder", async () => {
    const captured: { body?: string } = {};
    await provider(captured).generate(request([{ type: "video", data: "AAAA", mimeType: "video/mp4" }]));
    const parts = (JSON.parse(captured.body!) as { contents: Array<{ parts: unknown[] }> }).contents.at(-1)!.parts;
    expect(parts).toEqual([{ text: "[video:video/mp4]" }]);
  });
});
