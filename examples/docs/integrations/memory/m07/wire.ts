// Test plumbing for the memory-backend examples in this directory. Pages never show this file.
//
// `serve(origin, handler)` swaps `globalThis.fetch` so that every request to one origin reaches an
// in-process handler (a vendor emulator), records the request, and answers with the handler's JSON.
// A handler that throws answers with the status in its message (default 400), so the store's own
// error path runs. Requests to any other origin go to the fetch it replaced, which in the snippet
// runner is the network guard. Examples build their stores inside `main()`, after `serve()`, so the
// store's fetch client picks up the stub exactly as it would pick up the real `fetch`.
import type { MemoryEmbedder } from "@omega/memory";

export interface WireCall {
  readonly method: string;
  readonly url: string;
  /** Path plus query string, relative to the origin. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export type WireHandler = (method: string, path: string, body: unknown) => unknown;

export interface Served {
  readonly calls: WireCall[];
  restore(): void;
}

export function serve(origin: string, handler: WireHandler): Served {
  const previous = globalThis.fetch;
  const calls: WireCall[] = [];
  const target = new URL(origin).origin;
  const stub = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== target) return previous(input, init);
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const path = `${url.pathname}${url.search}`;
    calls.push({ method, url: url.href, path, headers, body });
    try {
      const result = await handler(method, path, body);
      const text = result === undefined ? "" : JSON.stringify(result);
      return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = Number(/\b([45]\d\d)\b/.exec(message)?.[1] ?? "400");
      return new Response(message, { status });
    }
  };
  globalThis.fetch = stub as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = previous;
    }
  };
}

/** Run `fn` with `origin` served by `handler`; the stub is removed afterwards, pass or fail. */
export async function withServed<T>(
  origin: string,
  handler: WireHandler,
  fn: (served: Served) => Promise<T>
): Promise<{ result: T; calls: WireCall[] }> {
  const served = serve(origin, handler);
  try {
    return { result: await fn(served), calls: served.calls };
  } finally {
    served.restore();
  }
}

/** Set environment variables for the length of `fn`, then put the old values back. */
export async function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const before = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await fn();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const CONCEPTS = [
  ["invoice", "invoices", "bill", "bills"],
  ["sign", "signature", "signs", "signed"],
  ["big", "large", "above"]
];

/**
 * A 4-wide stand-in embedder: one axis per concept, and a fourth axis for text that names none, so
 * no vector is all zeros (cosine indexes refuse those). "who must sign the big bills" and the
 * invoice rule share every axis and no content word; the espresso note shares none.
 */
export const conceptEmbedder: MemoryEmbedder = {
  id: "concept-v1",
  embed(text: string) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    const counts = CONCEPTS.map((synonyms) => words.filter((word) => synonyms.includes(word)).length);
    return [...counts, counts.every((count) => count === 0) ? 1 : 0];
  }
};

/** Parse a recorded request body that the store sent as JSON text inside a JSON field. */
export function jsonField(value: unknown): unknown {
  return typeof value === "string" ? JSON.parse(value) : value;
}
