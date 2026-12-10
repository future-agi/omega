/**
 * Replays a vendor recording for the native computer-use tests: each request gets the next recorded
 * response, and the requests sent are kept with every image replaced by "<png>", so a test can
 * compare them with the recorded requests.
 */
export interface RecordedExchange {
  readonly request: unknown;
  readonly status: number;
  readonly response: unknown;
}

export interface Replay {
  readonly fetch: typeof fetch;
  readonly sent: { readonly url: string; readonly headers: Record<string, string>; readonly body: unknown }[];
}

/** Replaces every base64 image payload with "<png>". */
export function scrubImages(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value), (key, v) => {
    if (key === "data" && typeof v === "string") return "<png>";
    if (key === "image_url" && typeof v === "string" && v.startsWith("data:")) return "<png>";
    return v;
  });
}

export function replay(exchanges: readonly RecordedExchange[]): Replay {
  const sent: Replay["sent"] = [];
  const replayFetch = (async (input: unknown, init?: RequestInit) => {
    const exchange = exchanges[sent.length];
    sent.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) }, body: scrubImages(JSON.parse(String(init?.body))) });
    if (exchange === undefined) throw new Error(`no recorded exchange for request ${sent.length}`);
    return new Response(JSON.stringify(exchange.response), { status: exchange.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: replayFetch, sent };
}
