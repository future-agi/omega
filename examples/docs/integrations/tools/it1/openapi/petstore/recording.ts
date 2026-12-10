// Record petstore.ts against a running Swagger Petstore, and replay it with no server. `record.ts`
// keeps every HTTP exchange of a live run and the lines it printed; `replay.ts` answers the same
// requests, in the same order, from that file, so the page can show the live run's output in a check
// that needs no Docker. A request the live run did not make fails the replay.
import { readFileSync } from "node:fs";
import path from "node:path";

export interface RecordedExchange {
  readonly method: string;
  readonly url: string;
  readonly requestBody?: string;
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export interface Recording {
  readonly server: string;
  readonly image: string;
  readonly recordedOn: string;
  readonly exchanges: readonly RecordedExchange[];
  readonly printed: readonly string[];
}

export const RECORDING = path.join(import.meta.dirname, "recorded", "petstore.json");

export function readRecording(): Recording {
  return JSON.parse(readFileSync(RECORDING, "utf8")) as Recording;
}

async function describe(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  const request = new Request(input, init);
  const body = request.body === null ? undefined : await request.text();
  return { method: request.method, url: request.url, ...(body ? { requestBody: body } : {}) };
}

/** A fetch that calls the real server and keeps each exchange. */
export function recordingFetch(exchanges: RecordedExchange[]): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const seen = await describe(input, init);
    const res = await fetch(input, init);
    const body = await res.text();
    const contentType = res.headers.get("content-type") ?? "";
    exchanges.push({ ...seen, status: res.status, contentType, body });
    return new Response(body, { status: res.status, headers: { "content-type": contentType } });
  }) as typeof fetch;
}

/** A fetch that answers from the recording, in order, and refuses anything the live run did not send. */
export function replayFetch(recording: Recording): { readonly fetchImpl: typeof fetch; readonly unused: () => number } {
  let next = 0;
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const seen = await describe(input, init);
    const exchange = recording.exchanges[next];
    if (exchange === undefined || exchange.method !== seen.method || exchange.url !== seen.url || exchange.requestBody !== seen.requestBody) {
      throw new Error(`replay: unexpected ${seen.method} ${seen.url}; the live run sent ${exchange ? `${exchange.method} ${exchange.url}` : "nothing more"}`);
    }
    next += 1;
    return new Response(exchange.body, { status: exchange.status, headers: { "content-type": exchange.contentType } });
  }) as typeof fetch;
  return { fetchImpl, unused: () => recording.exchanges.length - next };
}
