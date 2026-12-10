import { markTestFetch } from "@omega/core/testing";
/**
 * A stand-in for an OpenAI-compatible audio API, for the tests of the voice page.
 *
 * `createOmegaOpenAISpeechProvider` calls `<baseUrl>/audio/transcriptions` (a multipart form) and
 * `<baseUrl>/audio/speech` (JSON) with the `fetch` it was built with. `withSpeechApi` swaps the global
 * `fetch` for one that answers those two paths on any host and hands every other URL to the `fetch`
 * installed before it: the model replay (`withReplay` from `@omega/core/testing`), or the network guard.
 *
 * The stand-in treats audio as the UTF-8 bytes of the words, so a transcription returns the text the
 * test "recorded", and speech returns the reply's own bytes. `onCall` lets a test advance a
 * simulated clock as if each request took time.
 */

export interface SpeechCall {
  readonly api: "transcriptions" | "speech";
  readonly url: string;
  readonly authorization?: string;
  /** Form fields (transcriptions) or JSON fields (speech); the file reads `<type name>`. */
  readonly fields: Record<string, unknown>;
}

export interface SpeechFakeOptions {
  readonly onCall?: (call: SpeechCall) => void;
  /** Answer every request with this status and body instead. */
  readonly failWith?: { readonly status: number; readonly body: string };
}

const decoder = new TextDecoder();

export function createSpeechFetch(fallback: typeof fetch, options: SpeechFakeOptions = {}) {
  const calls: SpeechCall[] = [];
  const speechFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const api = url.pathname.endsWith("/audio/transcriptions")
      ? "transcriptions"
      : url.pathname.endsWith("/audio/speech") ? "speech" : undefined;
    if (api === undefined) return fallback(input, init);
    const headers = new Headers(init?.headers);
    const authorization = headers.get("authorization") ?? undefined;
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
    const call: SpeechCall = {
      api,
      url: url.href,
      ...(authorization !== undefined ? { authorization: authorization.replace(/ .+$/, " <redacted>") } : {}),
      fields
    };
    calls.push(call);
    options.onCall?.(call);
    if (options.failWith !== undefined) return new Response(options.failWith.body, { status: options.failWith.status });
    if (api === "transcriptions") return Response.json({ text: heard });
    const format = String(fields.response_format ?? "mp3");
    const type = format === "wav" ? "audio/wav" : "audio/mpeg";
    return new Response(new TextEncoder().encode(String(fields.input ?? "")), { headers: { "content-type": type } });
  };
  return { fetch: speechFetch as typeof fetch, calls };
}

/** Run `run` with the global `fetch` answering the audio API, then put the previous `fetch` back. */
export async function withSpeechApi<T>(
  run: () => Promise<T>,
  options: SpeechFakeOptions = {}
): Promise<{ readonly result: T; readonly calls: readonly SpeechCall[] }> {
  const previous = globalThis.fetch;
  const fake = createSpeechFetch(previous, options);
  globalThis.fetch = markTestFetch(fake.fetch);
  try {
    return { result: await run(), calls: fake.calls };
  } finally {
    globalThis.fetch = previous;
  }
}

/** "Record" an utterance: the stand-in's audio is the UTF-8 bytes of the words. */
export function recordUtterance(words: string): Uint8Array {
  return new TextEncoder().encode(words);
}

/** A clock a test moves by hand. */
export function simulatedClock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}
