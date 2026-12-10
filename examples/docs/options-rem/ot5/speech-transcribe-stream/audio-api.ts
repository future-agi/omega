// Test helper: a stand-in for an OpenAI-compatible transcription endpoint. `withAudioApi` swaps the
// global fetch for one that answers `/audio/transcriptions` on any host, records each request's form
// fields, and hands every other URL to the fetch installed before it. The stand-in's audio is the
// UTF-8 bytes of the words, so each chunk transcribes back to its own text.
export interface AudioRequest {
  readonly fields: Record<string, string>;
  readonly file: string;
}

export async function withAudioApi<T>(run: () => Promise<T>) {
  const previous = globalThis.fetch;
  const requests: AudioRequest[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.pathname.endsWith("/audio/transcriptions")) return previous(input, init);
    const fields: Record<string, string> = {};
    let file = "";
    let heard = "";
    if (init?.body instanceof FormData) {
      const entries: [string, FormDataEntryValue][] = [];
      init.body.forEach((value, key) => { entries.push([key, value]); });
      for (const [key, value] of entries) {
        if (typeof value === "string") fields[key] = value;
        else {
          file = `${value.type} ${value.name}`;
          heard = new TextDecoder().decode(await value.arrayBuffer());
        }
      }
    }
    requests.push({ fields, file });
    return Response.json({ text: heard });
  }) as typeof fetch;
  try {
    return { result: await run(), requests };
  } finally {
    globalThis.fetch = previous;
  }
}

export const said = (words: string) => new TextEncoder().encode(words);

export async function* stream(...parts: string[]) {
  for (const part of parts) yield said(part);
}
