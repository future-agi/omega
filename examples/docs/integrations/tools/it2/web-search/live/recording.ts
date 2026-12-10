// Record a live search and replay it later. `record.ts` runs search.ts against the real service and
// saves every HTTP exchange plus the lines it printed. `replay.ts` runs the same code with a fetch
// that answers from that file, so the page can show the live run's output in a check that needs no
// network. The replay refuses a request the live run did not make, in the order it made them.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { SearchFetch } from "@omega/core";

export interface RecordedExchange {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export interface Recording {
  /** Which keyless provider ran: `duckduckgo` or `searxng`. */
  readonly provider: string;
  /** The day of the live run, and the server image when it was self-hosted. */
  readonly recordedOn: string;
  readonly server?: string;
  /** The environment search.ts was given (no keys: these providers take none). */
  readonly env: Readonly<Record<string, string>>;
  readonly exchanges: readonly RecordedExchange[];
  /** What search.ts printed during the live run. */
  readonly printed: readonly string[];
}

export const RECORDED_DIR = path.join(import.meta.dirname, "recorded");

export function readRecording(provider: string): Recording {
  return JSON.parse(readFileSync(path.join(RECORDED_DIR, `${provider}.json`), "utf8")) as Recording;
}

/** A fetch that goes to the real service and keeps each exchange. */
export function recordingFetch(exchanges: RecordedExchange[]): SearchFetch {
  return async (url, init) => {
    const res = await fetch(url, init);
    const body = await res.text();
    exchanges.push({
      method: init?.method ?? "GET",
      url,
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      body
    });
    return new Response(body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "" } });
  };
}

/** A fetch that answers from a recording, in order, and fails on any request the live run did not make. */
export function replayFetch(recording: Recording): { readonly fetchImpl: SearchFetch; readonly unused: () => number } {
  let next = 0;
  const fetchImpl: SearchFetch = async (url, init) => {
    const exchange = recording.exchanges[next];
    const method = init?.method ?? "GET";
    if (exchange === undefined || exchange.method !== method || exchange.url !== url) {
      throw new Error(`replay: unexpected ${method} ${url}; the live run made ${exchange ? `${exchange.method} ${exchange.url}` : "no more requests"}`);
    }
    next += 1;
    return new Response(exchange.body, { status: exchange.status, headers: { "content-type": exchange.contentType } });
  };
  return { fetchImpl, unused: () => recording.exchanges.length - next };
}
