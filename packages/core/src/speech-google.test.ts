import { describe, expect, it } from "vitest";
import { createOmegaGoogleSpeechProvider } from "./speech-google.js";

interface Call {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, any>;
}

const b64 = (text: string): string => Buffer.from(text).toString("base64");

function fakeGoogle(options: { status?: number; transcripts?: readonly string[] } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, any>) : {}
    });
    if (options.status !== undefined) return new Response("denied", { status: options.status });
    if (url.endsWith("text:synthesize")) return Response.json({ audioContent: b64("mp3-bytes") });
    return Response.json({
      results: (options.transcripts ?? ["hello"]).map((transcript) => ({ alternatives: [{ transcript }] }))
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const TTS = "https://texttospeech.googleapis.com/v1/text:synthesize";
const STT = "https://speech.googleapis.com/v1/speech:recognize";

async function make(fetchImpl: typeof fetch, tokenSource: () => Promise<string> = async () => "tok") {
  return createOmegaGoogleSpeechProvider({ project: "p", tokenSource, fetch: fetchImpl });
}

describe("createOmegaGoogleSpeechProvider", () => {
  it("synthesize posts Cloud Text-to-Speech v1 text:synthesize with the default en-US-Chirp3-HD-Charon voice, MP3, bearer token and x-goog-user-project, and decodes audioContent", async () => {
    const { calls, fetchImpl } = fakeGoogle();
    const provider = await make(fetchImpl);
    const result = await provider.synthesize({ text: "hi" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(TTS);
    expect(calls[0]!.headers.authorization).toBe("Bearer tok");
    expect(calls[0]!.headers["x-goog-user-project"]).toBe("p");
    expect(calls[0]!.body.input).toEqual({ text: "hi" });
    expect(calls[0]!.body.voice).toEqual({ languageCode: "en-US", name: "en-US-Chirp3-HD-Charon" });
    expect(calls[0]!.body.audioConfig.audioEncoding).toBe("MP3");
    expect(result.format).toBe("mp3");
    expect(result.contentType).toBe("audio/mpeg");
    expect(Buffer.from(result.audio).toString()).toBe("mp3-bytes");
  });

  it("synthesize maps wav->LINEAR16, opus->OGG_OPUS, pcm->PCM and speed->speakingRate, deriving languageCode from a per-request voice", async () => {
    const { calls, fetchImpl } = fakeGoogle();
    const provider = await make(fetchImpl);
    const wav = await provider.synthesize({ text: "a", format: "wav", voice: "fr-FR-Chirp3-HD-Puck" });
    const opus = await provider.synthesize({ text: "a", format: "opus" });
    const pcm = await provider.synthesize({ text: "a", format: "pcm", speed: 1.25 });
    expect(calls[0]!.body.voice).toEqual({ languageCode: "fr-FR", name: "fr-FR-Chirp3-HD-Puck" });
    expect(calls.map((c) => c.body.audioConfig.audioEncoding)).toEqual(["LINEAR16", "OGG_OPUS", "PCM"]);
    expect([wav.contentType, opus.contentType, pcm.contentType]).toEqual(["audio/wav", "audio/ogg", "audio/pcm"]);
    expect(calls[0]!.body.audioConfig).not.toHaveProperty("speakingRate");
    expect(calls[2]!.body.audioConfig.speakingRate).toBe(1.25);
  });

  it("synthesize rejects an unsupported format (aac) before minting a token or calling fetch", async () => {
    const { calls, fetchImpl } = fakeGoogle();
    let tokens = 0;
    const provider = await make(fetchImpl, async () => {
      tokens += 1;
      return "tok";
    });
    await expect(provider.synthesize({ text: "a", format: "aac" })).rejects.toThrow(/mp3.*wav/s);
    expect(tokens).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("transcribe posts speech v1 speech:recognize with base64 audio, languageCode en-US by default, no encoding for WAV, and joins result transcripts", async () => {
    const { calls, fetchImpl } = fakeGoogle({ transcripts: [" hello", "world "] });
    const provider = await make(fetchImpl);
    const audio = new Uint8Array([1, 2, 3, 4]);
    const result = await provider.transcribe({ audio });
    expect(result.text).toBe("hello world");
    expect(calls[0]!.url).toBe(STT);
    expect(calls[0]!.headers.authorization).toBe("Bearer tok");
    expect(calls[0]!.headers["x-goog-user-project"]).toBe("p");
    expect(calls[0]!.body.config.languageCode).toBe("en-US");
    expect(calls[0]!.body.config).not.toHaveProperty("encoding");
    expect(calls[0]!.body.config).not.toHaveProperty("sampleRateHertz");
    expect(calls[0]!.body.audio.content).toBe(Buffer.from(audio).toString("base64"));
  });

  it("transcribe sends LINEAR16 with the rate from audio/pcm;rate=24000, OGG_OPUS and WEBM_OPUS at 48000, and maps language, model and prompt to languageCode, model and speechContexts", async () => {
    const { calls, fetchImpl } = fakeGoogle();
    const provider = await make(fetchImpl);
    const audio = new Uint8Array([9]);
    await provider.transcribe({ audio, mimeType: "audio/pcm;rate=24000" });
    await provider.transcribe({ audio, mimeType: "audio/ogg" });
    await provider.transcribe({ audio, mimeType: "audio/webm" });
    await provider.transcribe({ audio, language: "de-DE", model: "latest_long", prompt: "Omega" });
    expect(calls[0]!.body.config).toMatchObject({ encoding: "LINEAR16", sampleRateHertz: 24000 });
    expect(calls[1]!.body.config).toMatchObject({ encoding: "OGG_OPUS", sampleRateHertz: 48000 });
    expect(calls[2]!.body.config).toMatchObject({ encoding: "WEBM_OPUS", sampleRateHertz: 48000 });
    expect(calls[3]!.body.config).toMatchObject({
      languageCode: "de-DE",
      model: "latest_long",
      speechContexts: [{ phrases: ["Omega"] }]
    });
  });

  it("transcribe refuses audio/mpeg with an error naming the supported formats, before any request", async () => {
    const { calls, fetchImpl } = fakeGoogle();
    let tokens = 0;
    const provider = await make(fetchImpl, async () => {
      tokens += 1;
      return "tok";
    });
    await expect(provider.transcribe({ audio: new Uint8Array([1]), mimeType: "audio/mpeg" })).rejects.toThrow(/WAV.*FLAC.*PCM.*Ogg Opus.*WebM Opus/s);
    expect(calls).toHaveLength(0);
    expect(tokens).toBe(0);
  });

  it("a 403 answer throws 'Speech provider google-speech transcribe failed: 403' and 'synthesize failed: 403'", async () => {
    const { fetchImpl } = fakeGoogle({ status: 403 });
    const provider = await make(fetchImpl);
    await expect(provider.transcribe({ audio: new Uint8Array([1]) })).rejects.toThrow("Speech provider google-speech transcribe failed: 403");
    await expect(provider.synthesize({ text: "a" })).rejects.toThrow("Speech provider google-speech synthesize failed: 403");
  });

  it("an already-aborted signal rejects transcribe and synthesize before the token source is called", async () => {
    const { fetchImpl } = fakeGoogle();
    let tokens = 0;
    const provider = await make(fetchImpl, async () => {
      tokens += 1;
      return "tok";
    });
    const controller = new AbortController();
    controller.abort();
    await expect(provider.transcribe({ audio: new Uint8Array([1]), signal: controller.signal })).rejects.toThrow();
    await expect(provider.synthesize({ text: "a", signal: controller.signal })).rejects.toThrow();
    expect(tokens).toBe(0);
  });

  it("synthesizeStream yields one speech.synthesis.audio_delta and then speech.synthesis.completed with the same bytes", async () => {
    const { fetchImpl } = fakeGoogle();
    const provider = await make(fetchImpl);
    const events = [];
    for await (const event of provider.synthesizeStream!({ text: "hi" })) events.push(event);
    expect(events.map((e) => e.kind)).toEqual(["speech.synthesis.audio_delta", "speech.synthesis.completed"]);
    const [delta, done] = events;
    expect(delta!.kind === "speech.synthesis.audio_delta" && Buffer.from(delta.audio).toString()).toBe("mp3-bytes");
    expect(done!.kind === "speech.synthesis.completed" && Buffer.from(done.result.audio).toString()).toBe("mp3-bytes");
  });

  it("plugs into runOmegaVoiceTurn and createOmegaBufferedStreamingSpeechProvider: an audio turn round-trips through the fake Google endpoints", async () => {
    const { runOmegaVoiceTurn, createOmegaBufferedStreamingSpeechProvider } = await import("./index.js");
    const { calls, fetchImpl } = fakeGoogle({ transcripts: ["open the branch"] });
    const provider = await make(fetchImpl);
    const seen: string[] = [];
    const turn = await runOmegaVoiceTurn({
      speech: provider,
      audio: new Uint8Array([1, 2]),
      run: async (transcript) => {
        seen.push(transcript);
        return "done";
      }
    });
    expect(seen).toEqual(["open the branch"]);
    expect(turn.responseText).toBe("done");
    expect(Buffer.from(turn.responseAudio).toString()).toBe("mp3-bytes");
    expect(calls.map((c) => c.url)).toEqual([STT, TTS]);

    const buffered = createOmegaBufferedStreamingSpeechProvider(provider);
    async function* chunks() {
      yield new Uint8Array([1]);
      yield new Uint8Array([2]);
    }
    const deltas: string[] = [];
    for await (const event of buffered.transcribeStream!({ audioStream: chunks() })) {
      if (event.kind === "speech.transcription.delta") deltas.push(event.textDelta);
    }
    expect(deltas.length).toBe(2);
  }, 60_000);

  it("@omega/core exports createOmegaGoogleSpeechProvider", async () => {
    const mod = (await import("./index.js")) as Record<string, unknown>;
    expect(typeof mod.createOmegaGoogleSpeechProvider).toBe("function");
  }, 60_000);

  it("refuses a speed outside Google's 0.25 to 2.0 speakingRate range before a token is minted or a request is sent", async () => {
    const { calls, fetchImpl } = fakeGoogle();
    let tokens = 0;
    const provider = await make(fetchImpl, async () => { tokens += 1; return "tok"; });
    for (const speed of [0.2, 2.5, 0, -1, Number.NaN]) {
      await expect(provider.synthesize({ text: "a", speed }), `speed ${speed}`).rejects.toThrow(/speed .* 0\.25 .* 2/);
    }
    expect(tokens).toBe(0);
    expect(calls).toHaveLength(0);
    await provider.synthesize({ text: "a", speed: 0.25 });
    await provider.synthesize({ text: "a", speed: 2 });
    expect(calls.map((call) => call.body.audioConfig.speakingRate)).toEqual([0.25, 2]);
  });
});

describe("error bodies are screened for the access token before they reach the message", () => {
  const body403 = (body: string): typeof fetch => (async () => new Response(body, { status: 403 })) as typeof fetch;
  const verbs = ["synthesize", "transcribe"] as const;
  const run = async (verb: (typeof verbs)[number], fetchImpl: typeof fetch, token: string): Promise<Error> => {
    const provider = await make(fetchImpl, async () => token);
    const call = verb === "synthesize" ? provider.synthesize({ text: "a" }) : provider.transcribe({ audio: new Uint8Array([1]) });
    const error = await call.then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  };

  for (const verb of verbs) {
    it(`${verb}: a long token in a long body is redacted, the body is cut to 500 characters and marked [truncated]`, async () => {
      const token = `ya29.c67-fake-${"Q".repeat(24)}`;
      const message = (await run(verb, body403(`${token}${"x".repeat(5000)}`), token)).message;
      const prefix = `Speech provider google-speech ${verb} failed: 403 `;
      expect(message.startsWith(prefix)).toBe(true);
      expect(message).not.toContain(token);
      expect(message.endsWith(" [truncated]")).toBe(true);
      expect(message.length).toBeLessThanOrEqual(prefix.length + 500 + 12);
    });

    it(`${verb}: a token that sits across the 500-character bound leaves no 8-character fragment`, async () => {
      const token = `ya29.c67-fake-${"Q".repeat(24)}`;
      const message = (await run(verb, body403(`${"x".repeat(490)}${token}${"x".repeat(5000)}`), token)).message;
      for (let offset = 0; offset + 8 <= token.length; offset += 1) {
        expect(message.includes(token.slice(offset, offset + 8))).toBe(false);
      }
    });

    it(`${verb}: a token with no secret shape is masked by value`, async () => {
      const token = "kqjwmvbnzlrtghfdsapoiuycemtlwnrb";
      expect(token).toHaveLength(32);
      const message = (await run(verb, body403(`{"error":"${token}"}`), token)).message;
      expect(message).not.toContain(token);
    });

    it(`${verb}: a token shorter than 8 characters withholds the whole body`, async () => {
      const token = "Zq9Wv";
      const message = (await run(verb, body403(`bad credential ${token} here`), token)).message;
      expect(message).not.toContain(token);
      expect(message).toContain("[body withheld]");
    });
  }
});
