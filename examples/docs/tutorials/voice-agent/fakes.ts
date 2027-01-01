/**
 * Stand-ins for the voice agent tutorial's tests: none of this is part of the agent you build.
 *
 * - `withAudioApi` answers OpenAI's two audio endpoints (`/audio/transcriptions`, `/audio/speech`) on
 *   any host, and passes every other request to the `fetch` installed before it: the model replay of
 *   `withReplay` from `@future-agi/omega-core/testing`. Its "audio" is the UTF-8 bytes of the words, so a transcription returns
 *   what the test "recorded", and speech returns the reply's own bytes. Given a clock, it moves the
 *   clock as if each request took time: `sttMs`, `ttsMs`, and `modelMs[i]` for the i-th model request.
 *   It honours the request's abort signal, as a real `fetch` does.
 * - `FakeRoom` and `FakeSpeaker` have the shapes a LiveKit-style room SDK gives; `FakeMicTrack` is a
 *   caller's utterances as a frame stream, the shape `fromLiveKitAudioTrack` gives for a real track.
 * - `modelExchange` is one recorded model reply for any model id `model.ts` accepts, `vertex:` ids
 *   included. `withVertexKey` writes a service-account key file with a throwaway RSA key, points
 *   `OMEGA_VERTEX_CREDS` at it, and answers Google's token endpoint, so a `vertex:` model runs keyless.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeRealtimeDataChannelOutgoingMessage,
  type RealtimeDataChannelOutgoingMessage,
  type RealtimeRoomDataChannelPublishOptions,
  type RealtimeRoomLike,
  type RealtimeRoomMediaFrame
} from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import {
  type ReplayExchange,
  type ReplayExpectation,
  replyExchange,
  type ReplyOptions,
  vendorReply,
  markTestFetch
} from "@future-agi/omega-core/testing";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What a microphone capture of `words` looks like to the stand-in audio API. */
export const recordUtterance = (words: string): Uint8Array => encoder.encode(words);

/** A clock a test moves by hand, so stage timings do not depend on this machine. */
export function simulatedClock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

export interface AudioCall {
  readonly api: "transcriptions" | "speech";
  readonly authorization?: string;
  /** Form fields (transcriptions) or JSON fields (speech); the file reads `<type name>`. */
  readonly fields: Record<string, unknown>;
}

export interface AudioApiOptions {
  readonly clock?: { advance(ms: number): void };
  readonly sttMs?: number;
  readonly ttsMs?: number;
  readonly modelMs?: readonly number[];
}

function aborted(signal: AbortSignal | null | undefined): Error | undefined {
  if (!signal?.aborted) return undefined;
  return signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

/** Run `run` with `fetch` answering the audio API, then put the previous `fetch` back. */
export async function withAudioApi<T>(run: () => Promise<T>, options: AudioApiOptions = {}) {
  const previous = globalThis.fetch;
  const calls: AudioCall[] = [];
  let modelRequests = 0;
  const audioFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const api = url.pathname.endsWith("/audio/transcriptions")
      ? "transcriptions"
      : url.pathname.endsWith("/audio/speech") ? "speech" : undefined;
    if (api === undefined) {
      options.clock?.advance(options.modelMs?.[modelRequests] ?? 0);
      modelRequests += 1;
      return previous(input, init);
    }
    const signalError = aborted(init?.signal);
    if (signalError) throw signalError;
    const authorization = new Headers(init?.headers).get("authorization") ?? undefined;
    let fields: Record<string, unknown> = {};
    let heard = "";
    if (init?.body instanceof FormData) {
      const entries: [string, FormDataEntryValue][] = [];
      init.body.forEach((value, key) => { entries.push([key, value]); });
      for (const [key, value] of entries) {
        if (typeof value === "string") fields[key] = value;
        else {
          fields[key] = `<${value.type} ${value.name}>`;
          heard = decoder.decode(await value.arrayBuffer());
        }
      }
    } else if (typeof init?.body === "string") {
      fields = JSON.parse(init.body) as Record<string, unknown>;
    }
    calls.push({
      api,
      ...(authorization !== undefined ? { authorization: authorization.replace(/ .+$/, " <redacted>") } : {}),
      fields
    });
    options.clock?.advance((api === "transcriptions" ? options.sttMs : options.ttsMs) ?? 0);
    await Promise.resolve();
    const late = aborted(init?.signal);
    if (late) throw late;
    if (api === "transcriptions") return Response.json({ text: heard });
    const type = fields.response_format === "wav" ? "audio/wav" : "audio/mpeg";
    const audio = encoder.encode(String(fields.input ?? ""));
    return new Response(audio, { headers: { "content-type": type } });
  };
  globalThis.fetch = markTestFetch(audioFetch as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

type Listener = (...args: unknown[]) => unknown;

class Emitter {
  private readonly listeners = new Map<string, Set<Listener>>();
  on(event: string, listener: Listener): this {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
    return this;
  }
  off(event: string, listener: Listener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }
  protected async emit(event: string, ...args: unknown[]): Promise<void> {
    for (const listener of this.listeners.get(event) ?? []) await listener(...args);
  }
}

/** The agent's side of a room: what it publishes on the data channel is decoded into `published`. */
export class FakeRoom extends Emitter implements RealtimeRoomLike {
  readonly published: RealtimeDataChannelOutgoingMessage[] = [];
  /** The options of each publish, in order: who the room sends it to. */
  readonly publishOptions: (RealtimeRoomDataChannelPublishOptions | undefined)[] = [];
  readonly localParticipant = {
    publishData: async (data: Uint8Array, options?: RealtimeRoomDataChannelPublishOptions) => {
      this.published.push(decodeRealtimeDataChannelOutgoingMessage(data));
      this.publishOptions.push(options);
    }
  };
  /** A client's command on the data channel, as the room SDK delivers it. */
  async send(command: Record<string, unknown>, from = "caller", topic = "omega.realtime") {
    await this.emit("dataReceived", encoder.encode(JSON.stringify(command)), { identity: from }, undefined, topic);
  }
}

/**
 * A caller's microphone, as an async stream of utterances: `speak(words)` sends one final audio frame
 * whose bytes are the words, and resolves once the agent has handled it (asked for the next frame).
 */
export class FakeMicTrack implements AsyncIterable<RealtimeRoomMediaFrame> {
  readonly kind = "audio" as const;
  private sequence = 0;
  private readonly queued: RealtimeRoomMediaFrame[] = [];
  private readonly handled: (() => void)[] = [];
  private waiting: ((result: IteratorResult<RealtimeRoomMediaFrame>) => void) | undefined;
  private ended = false;
  constructor(readonly id: string) {}

  speak(words: string): Promise<void> {
    this.sequence += 1;
    const frame: RealtimeRoomMediaFrame = {
      kind: "audio",
      data: encoder.encode(words),
      mimeType: "audio/wav",
      sequence: this.sequence,
      durationMs: 20,
      final: true
    };
    const done = new Promise<void>((resolve) => this.handled.push(resolve));
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting) waiting({ value: frame, done: false });
    else this.queued.push(frame);
    return done;
  }

  end(): void {
    this.ended = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<RealtimeRoomMediaFrame> {
    return {
      next: () => {
        this.handled.shift()?.(); // asking for the next frame means the last one was handled
        const frame = this.queued.shift();
        if (frame) return Promise.resolve({ value: frame, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.waiting = resolve; });
      }
    };
  }
}

/** The room's audio output: records what it played and whether it was stopped. */
export class FakeSpeaker {
  readonly played: { text: string; contentType: string }[] = [];
  stopped = 0;
  async play(audio: Uint8Array, contentType: string) {
    this.played.push({ text: decoder.decode(audio), contentType });
  }
  stop() {
    this.stopped += 1;
  }
}

/** The Vertex AI endpoint a `vertex:` model calls, for the project in the throwaway key. */
export const VERTEX_URL =
  "https://aiplatform.googleapis.com/v1/projects/docs-project/locations/global/endpoints/openapi/chat/completions";

/** One model reply from the vendor behind `model`. Vertex AI speaks the Chat Completions wire format. */
export function modelExchange(model: string, reply: ReplyOptions, expect?: ReplayExpectation): ReplayExchange {
  if (!model.startsWith("vertex:")) return replyExchange(model, reply, expect);
  return {
    request: { method: "POST", url: VERTEX_URL, ...(expect !== undefined ? { expect } : {}) },
    response: vendorReply(MODELS.google, reply)
  };
}

/**
 * Run `run` with a throwaway service-account key in `OMEGA_VERTEX_CREDS` and Google's token endpoint
 * answered here. Call it inside `withReplay`, so every other request still goes to the replay.
 */
export async function withVertexKey<T>(run: () => Promise<T>) {
  const dir = mkdtempSync(join(tmpdir(), "omega-voice-vertex-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(join(dir, "key.json"), JSON.stringify({
    project_id: "docs-project",
    client_email: "docs@docs-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" })
  }));
  const saved = process.env.OMEGA_VERTEX_CREDS;
  process.env.OMEGA_VERTEX_CREDS = join(dir, "key.json");
  const replay = globalThis.fetch;
  let tokens = 0;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://oauth2.googleapis.com/token") return replay(input, init);
    tokens += 1;
    return Response.json({ access_token: "vertex-access-token", expires_in: 3600 });
  }) as typeof fetch);
  try {
    return { result: await run(), tokens };
  } finally {
    globalThis.fetch = replay;
    if (saved === undefined) delete process.env.OMEGA_VERTEX_CREDS;
    else process.env.OMEGA_VERTEX_CREDS = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}
