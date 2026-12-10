import { describe, expect, it } from "vitest";

import { createVertexTtsProvider } from "./vertex-tts.js";

function res(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response;
}

const SA = { client_email: "x@y.iam.gserviceaccount.com", private_key: "k" };

describe("createVertexTtsProvider", () => {
  it("SPEECH: synthesizes via Cloud TTS, deriving languageCode from the voice name, returns mp3 bytes", async () => {
    const audio = Buffer.from("SPEECH-BYTES").toString("base64");
    let seenUrl = "";
    let seenBody: Record<string, unknown> = {};
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seenUrl = String(url);
      seenBody = JSON.parse(String(init.body));
      return res({ audioContent: audio });
    }) as unknown as typeof fetch;

    const provider = createVertexTtsProvider({ serviceAccount: SA, project: "p", location: "us-central1", tokenSource: async () => "tok", fetch: fetchImpl });
    const media = await provider.generateAudio("Hello", { kind: "speech", voice: "en-GB-Chirp3-HD-Kore" });
    expect(seenUrl).toBe("https://texttospeech.googleapis.com/v1/text:synthesize");
    expect((seenBody.voice as Record<string, unknown>).name).toBe("en-GB-Chirp3-HD-Kore");
    expect((seenBody.voice as Record<string, unknown>).languageCode).toBe("en-GB"); // derived from the name prefix
    expect((seenBody.input as Record<string, unknown>).text).toBe("Hello");
    expect(Buffer.from(media.bytes).toString()).toBe("SPEECH-BYTES");
    expect(media.mime).toBe("audio/mpeg");
  });

  it("SPEECH: a voice that is not a Cloud TTS voice name (a model's \"warm male presenter\") falls back to the default voice", async () => {
    // Measured live: Gemini wrote voice "Confident male tech presenter" for the audio plan; Cloud TTS answered 400
    // and the clip silently degraded to a script. Only a real "<lang>-<REGION>-..." voice name is sent as one.
    const names: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      names.push(((JSON.parse(String(init.body)).voice) as { name: string }).name);
      return res({ audioContent: Buffer.from("x").toString("base64") });
    }) as unknown as typeof fetch;
    const provider = createVertexTtsProvider({ serviceAccount: SA, project: "p", location: "us-central1", voice: "en-US-Chirp3-HD-Aoede", tokenSource: async () => "tok", fetch: fetchImpl });
    await provider.generateAudio("a", { kind: "speech", voice: "Confident male tech presenter" });
    await provider.generateAudio("b", { kind: "speech", voice: "Charon" });
    await provider.generateAudio("c", { kind: "speech", voice: "fr-FR-Chirp3-HD-Puck" });
    await provider.generateAudio("d", { kind: "speech" });
    expect(names).toEqual(["en-US-Chirp3-HD-Aoede", "en-US-Chirp3-HD-Aoede", "fr-FR-Chirp3-HD-Puck", "en-US-Chirp3-HD-Aoede"]);
  });

  it("MUSIC: routes to Vertex Lyria predict and returns the inline WAV bytes", async () => {
    const audio = Buffer.from("MUSIC-BYTES").toString("base64");
    let seenUrl = "";
    const fetchImpl = (async (url: string) => {
      seenUrl = String(url);
      return res({ predictions: [{ audioContent: audio, mimeType: "audio/wav" }] });
    }) as unknown as typeof fetch;
    const provider = createVertexTtsProvider({ serviceAccount: SA, project: "p", location: "us-central1", tokenSource: async () => "tok", fetch: fetchImpl });
    const media = await provider.generateAudio("lofi beat", { kind: "music" });
    expect(seenUrl).toContain("/publishers/google/models/lyria-002:predict");
    expect(Buffer.from(media.bytes).toString()).toBe("MUSIC-BYTES");
    expect(media.mime).toBe("audio/wav");
  });

  it("throws (degradable) when synthesis is denied", async () => {
    const fetchImpl = (async () => res({ error: { message: "PERMISSION_DENIED" } }, false, 403)) as unknown as typeof fetch;
    const provider = createVertexTtsProvider({ serviceAccount: SA, project: "p", location: "us-central1", tokenSource: async () => "tok", fetch: fetchImpl });
    await expect(provider.generateAudio("x", { kind: "speech" })).rejects.toThrow(/synthesize failed: 403/);
  });
});
