import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkServeSpeechProviderConformance,
  createServeSpeechProvider,
  loadServeEnvFromArgs,
  serveSpeechProviderSetupToJson
} from "./serve-speech-provider.js";

describe("serve speech provider config", () => {
  it("leaves speech disabled when no speech provider config is present", () => {
    expect(createServeSpeechProvider([], {})).toBeUndefined();
  });

  it("requires a speech base URL only when speech is requested", () => {
    expect(() => createServeSpeechProvider(["--speech-provider", "audio-compatible"], {}))
      .toThrow("Missing --speech-base-url or OMEGA_SPEECH_BASE_URL");
  });

  it("builds a buffered audio-compatible speech provider without exposing the credential value", async () => {
    const secret = "secret-speech-key";
    const captured: Array<{ readonly url: string; readonly authorization: string | null; readonly body: unknown }> = [];
    const setup = createServeSpeechProvider([
      "--speech-provider",
      "audio-compatible",
      "--speech-provider-id",
      "room-speech",
      "--speech-base-url",
      "https://speech.example.test/v1",
      "--speech-api-key-env",
      "TEST_SPEECH_KEY",
      "--speech-transcribe-model",
      "omega-stt"
    ], {
      TEST_SPEECH_KEY: secret
    }, {
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        captured.push({
          url: String(url),
          authorization: new Headers(init?.headers).get("authorization"),
          body: init?.body
        });
        return Response.json({ text: captured.length === 1 ? "hello" : "omega" });
      }) as typeof fetch
    });

    const events = [];
    async function* audioStream() {
      yield new Uint8Array([1]);
      yield new Uint8Array([2]);
    }
    for await (const event of setup!.provider.transcribeStream!({ audioStream: audioStream(), mimeType: "audio/pcm" })) {
      events.push(event);
    }

    expect(setup).toMatchObject({
      id: "room-speech",
      kind: "audio-compatible",
      credentialRef: "TEST_SPEECH_KEY",
      credentialAvailable: true
    });
    expect(setup!.provider.id).toBe("room-speech");
    expect(serveSpeechProviderSetupToJson(setup!)).toEqual({
      protocol: "omega-serve-speech-provider/v0",
      providerId: "room-speech",
      kind: "audio-compatible",
      credentialRef: "TEST_SPEECH_KEY",
      credentialAvailable: true,
      bufferedStreaming: true
    });
    expect(captured.map((request) => request.url)).toEqual([
      "https://speech.example.test/v1/audio/transcriptions",
      "https://speech.example.test/v1/audio/transcriptions"
    ]);
    expect(captured.map((request) => request.authorization)).toEqual([
      `Bearer ${secret}`,
      `Bearer ${secret}`
    ]);
    expect((captured[0]!.body as FormData).get("model")).toBe("omega-stt");
    expect(events).toEqual([
      { kind: "speech.transcription.delta", textDelta: "hello", transcript: "hello" },
      { kind: "speech.transcription.delta", textDelta: "omega", transcript: "hello omega" },
      { kind: "speech.transcription.completed", result: { text: "hello omega" } }
    ]);
    expect(JSON.stringify(setup)).not.toContain(secret);
  });

  it("--speech-min-chunk-bytes joins live audio chunks before each transcription request", async () => {
    const requests: string[] = [];
    const setup = createServeSpeechProvider([
      "--speech-provider", "audio-compatible",
      "--speech-base-url", "https://speech.example.test/v1",
      "--speech-min-chunk-bytes", "4"
    ], {}, {
      fetch: (async (url: string | URL | Request) => {
        requests.push(String(url));
        return Response.json({ text: `part${requests.length}` });
      }) as typeof fetch
    });
    async function* frames() {
      for (let frame = 0; frame < 10; frame += 1) yield new Uint8Array([frame]);
    }
    let text = "";
    for await (const event of setup!.provider.transcribeStream!({ audioStream: frames(), mimeType: "audio/pcm" })) {
      if (event.kind === "speech.transcription.completed") text = event.result.text;
    }
    // 10 one-byte frames at 4 bytes per request: 4 + 4 + the last 2.
    expect(requests).toHaveLength(3);
    expect(text).toBe("part1 part2 part3");
    expect(serveSpeechProviderSetupToJson(setup!)).toMatchObject({ bufferedStreaming: true, minChunkBytes: 4 });
    expect(() => createServeSpeechProvider([
      "--speech-provider", "audio-compatible", "--speech-base-url", "https://speech.example.test/v1", "--speech-min-chunk-bytes", "lots"
    ], {})).toThrow(/--speech-min-chunk-bytes must be a positive integer/);
  });

  it("loads serve env-file values into the local env map without mutating process.env", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-serve-speech-env-"));
    const original = process.env.TEST_SPEECH_ENV_FILE_KEY;
    try {
      delete process.env.TEST_SPEECH_ENV_FILE_KEY;
      const envFile = path.join(tmp, ".env");
      await writeFile(envFile, [
        "OMEGA_SPEECH_BASE_URL=https://speech.env.test/v1",
        "TEST_SPEECH_ENV_FILE_KEY=from-file"
      ].join("\n"), "utf8");

      const env = await loadServeEnvFromArgs(["--env-file", envFile], { OMEGA_MODEL: "local-model" });
      const setup = createServeSpeechProvider([
        "--speech-provider",
        "audio-compatible",
        "--speech-api-key-env",
        "TEST_SPEECH_ENV_FILE_KEY"
      ], env);

      expect(env).toMatchObject({
        OMEGA_MODEL: "local-model",
        OMEGA_SPEECH_BASE_URL: "https://speech.env.test/v1",
        TEST_SPEECH_ENV_FILE_KEY: "from-file"
      });
      expect(setup).toMatchObject({
        id: "omega-speech",
        credentialRef: "TEST_SPEECH_ENV_FILE_KEY",
        credentialAvailable: true
      });
      expect(process.env.TEST_SPEECH_ENV_FILE_KEY).toBeUndefined();
    } finally {
      if (original === undefined) {
        delete process.env.TEST_SPEECH_ENV_FILE_KEY;
      } else {
        process.env.TEST_SPEECH_ENV_FILE_KEY = original;
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("emits redacted speech provider conformance with optional live smoke", async () => {
    const secret = "secret-live-speech-key";
    const setup = createServeSpeechProvider([
      "--speech-provider",
      "audio-compatible",
      "--speech-provider-id",
      "live-speech",
      "--speech-base-url",
      "https://speech.live.test/v1",
      "--speech-api-key-env",
      "LIVE_SPEECH_KEY"
    ], {
      LIVE_SPEECH_KEY: secret
    }, {
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith("/audio/speech")) {
          return new Response(new Uint8Array([1, 2, 3]), {
            headers: { "content-type": "audio/wav" }
          });
        }
        return Response.json({ text: "heard omega" });
      }) as typeof fetch
    });

    const report = await checkServeSpeechProviderConformance(setup!, {
      liveSmoke: true,
      sampleAudio: new Uint8Array([7, 8, 9]),
      forbiddenSubstrings: [secret]
    });

    expect(report).toMatchObject({
      protocol: "omega-serve-speech-provider-conformance/v0",
      providerId: "live-speech",
      status: "passed",
      ready: true,
      liveSmoke: {
        enabled: true,
        synthesisAudioBytes: 3,
        synthesisDeltaCount: 1,
        transcriptionTextLength: "heard omega".length
      }
    });
    expect(report.gates.map((gate) => [gate.id, gate.status])).toEqual(expect.arrayContaining([
      ["streaming_transcription", "passed"],
      ["streaming_synthesis", "passed"],
      ["live_synthesis_smoke", "passed"],
      ["live_transcription_smoke", "passed"],
      ["no_secret_output", "passed"]
    ]));
    expect(JSON.stringify(report)).not.toContain(secret);
  });
});

describe("serve speech utterance mode", () => {
  /** An Int16 little-endian buffer of one constant sample: 640 bytes per 20 ms at 16 kHz. */
  const pcm16 = (amp: number, ms = 20, rate = 16_000) => {
    const samples = (rate * ms) / 1000;
    const bytes = new Uint8Array(samples * 2);
    for (let index = 0; index < samples; index += 1) new DataView(bytes.buffer).setInt16(index * 2, amp, true);
    return bytes;
  };
  const BASE = ["--speech-provider", "audio-compatible", "--speech-base-url", "https://speech.example.test/v1"];
  const SPEECH = (count: number) => Array.from({ length: count }, () => pcm16(8000));
  const SILENCE = (count: number) => Array.from({ length: count }, () => pcm16(0));

  async function transcribe(extra: readonly string[], frames: readonly Uint8Array[], mimeType: string | undefined) {
    const files: Array<{ readonly name: string; readonly type: string; readonly head: string; readonly size: number }> = [];
    const setup = createServeSpeechProvider([...BASE, ...extra], {}, {
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const file = (init!.body as FormData).get("file") as File;
        const bytes = new Uint8Array(await file.arrayBuffer());
        files.push({ name: file.name, type: file.type, head: new TextDecoder().decode(bytes.subarray(0, 4)), size: bytes.byteLength });
        return Response.json({ text: `u${files.length}` });
      }) as typeof fetch
    });
    async function* stream() { for (const frame of frames) yield frame; }
    let text = "";
    for await (const event of setup!.provider.transcribeStream!({ audioStream: stream(), ...(mimeType !== undefined ? { mimeType } : {}) })) {
      if (event.kind === "speech.transcription.completed") text = event.result.text;
    }
    return { files, text, setup: setup! };
  }

  it("default auto transcribes audio/pcm;rate=16000 frames once per utterance", async () => {
    const { files, text } = await transcribe([], [...SPEECH(20), ...SILENCE(30), ...SPEECH(20)], "audio/pcm;rate=16000");
    expect(files).toHaveLength(2);
    for (const file of files) expect(file).toMatchObject({ name: "utterance.wav", type: "audio/wav", head: "RIFF" });
    expect(text).toBe("u1 u2");
  });

  it("--speech-pcm-sample-rate 16000 cuts bare audio/pcm frames at pauses", async () => {
    const { files } = await transcribe(["--speech-pcm-sample-rate", "16000"], [...SPEECH(20), ...SILENCE(30), ...SPEECH(20)], "audio/pcm");
    expect(files).toHaveLength(2);
    for (const file of files) expect(file.name).toBe("utterance.wav");
  });

  it("--speech-min-silence-ms 200 cuts at a 300 ms pause", async () => {
    const { files } = await transcribe(["--speech-min-silence-ms", "200"], [...SPEECH(20), ...SILENCE(15), ...SPEECH(20)], "audio/pcm;rate=16000");
    expect(files).toHaveLength(2);
  });

  it("--speech-utterance on joins bare audio/pcm byte frames into one request", async () => {
    const frames = Array.from({ length: 10 }, (_, frame) => new Uint8Array([frame + 1]));
    const { files } = await transcribe(["--speech-utterance", "on"], frames, "audio/pcm");
    expect(files).toHaveLength(1);
    expect(files[0]!.size).toBe(10);
  });

  it("--speech-utterance rejects other values", () => {
    expect(() => createServeSpeechProvider([...BASE, "--speech-utterance", "sometimes"], {})).toThrow(/--speech-utterance must be auto, on or off/);
  });

  it("--speech-utterance on with --speech-min-chunk-bytes throws", () => {
    expect(() => createServeSpeechProvider([...BASE, "--speech-utterance", "on", "--speech-min-chunk-bytes", "4"], {}))
      .toThrow(/cannot be combined with --speech-min-chunk-bytes/);
  });

  it("--speech-pcm-sample-rate rejects non-positive integers", () => {
    for (const bad of ["0", "abc"]) {
      expect(() => createServeSpeechProvider([...BASE, "--speech-pcm-sample-rate", bad], {})).toThrow(/--speech-pcm-sample-rate must be a positive integer/);
    }
  });

  it("bootstrap JSON records explicit utterance config", () => {
    const setup = createServeSpeechProvider([...BASE, "--speech-utterance", "on", "--speech-pcm-sample-rate", "16000"], {});
    expect(serveSpeechProviderSetupToJson(setup!)).toMatchObject({ bufferedStreaming: true, utterance: { mode: "on", pcmSampleRate: 16000 } });
  });

  // Guards: these pass before the change.
  it("guard: audio/wav chunks stay one request each under auto, even with --speech-pcm-sample-rate", async () => {
    const { files } = await transcribe(["--speech-pcm-sample-rate", "16000"], [new Uint8Array([1, 2]), new Uint8Array([3, 4])], "audio/wav");
    expect(files).toHaveLength(2);
  });

  it("guard: audio/L16;rate=16000 stays per-chunk under auto", async () => {
    const { files } = await transcribe([], SPEECH(3), "audio/L16;rate=16000");
    expect(files).toHaveLength(3);
  });

  it("guard: --speech-utterance off keeps one request per chunk for audio/pcm;rate=16000", async () => {
    const { files } = await transcribe(["--speech-utterance", "off"], SPEECH(5), "audio/pcm;rate=16000");
    expect(files).toHaveLength(5);
  });
});
