// Shared by the Cohere, IBM watsonx.ai, SAP AI Core, Claude on Vertex AI and Vertex AI MaaS pages: a `fetch` that
// answers each request with the next scripted response and records the request as the provider sent it. No key, no
// network: the script stands in for the vendor, and the provider code that reads the answers is the real one.
import { markTestFetch } from "@omega/core/testing";

export interface SeenRequest {
  readonly method: string;
  readonly url: string;
  /** Every header, lower-cased, with the value the provider sent. */
  readonly headers: Readonly<Record<string, string>>;
  /** The body as sent: JSON text, or a form body for a token exchange. */
  readonly body: string;
}

/** A `text/event-stream` response with one `data:` event per object (and its `type` as the event name). */
export function sseResponse(events: readonly Record<string, unknown>[]): Response {
  const text = events
    .map((event) => `${typeof event.type === "string" ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A JSON response. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * Run `run` with `globalThis.fetch` answering from `answers`, in order, and with `env` set. Restores
 * both afterwards. Fails when a request has no answer left or an answer goes unused. The stand-in is marked
 * with `markTestFetch` unless `markAsTest` is `false`: a model provider built with no `fetch` sends its calls
 * to `globalThis.fetch` only when it carries that mark, and otherwise uses Omega's own transport.
 */
export async function withScriptedFetch<T>(
  answers: readonly ((request: SeenRequest) => Response)[],
  env: Readonly<Record<string, string>>,
  run: () => Promise<T>,
  options: { readonly markAsTest?: boolean } = {}
): Promise<{ readonly result: T; readonly requests: readonly SeenRequest[] }> {
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  const original = globalThis.fetch;
  const requests: SeenRequest[] = [];
  const scripted = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const request = { method: (init?.method ?? "GET").toUpperCase(), url: String(input), headers, body: String(init?.body ?? "") };
    requests.push(request);
    const answer = answers[requests.length - 1];
    if (answer === undefined) throw new Error(`No scripted answer for request ${requests.length}: ${request.method} ${request.url}`);
    return answer(request);
  }) as typeof fetch;
  globalThis.fetch = options.markAsTest === false ? scripted : markTestFetch(scripted);
  try {
    const result = await run();
    if (requests.length !== answers.length) throw new Error(`${answers.length - requests.length} scripted answer(s) went unused.`);
    return { result, requests };
  } finally {
    globalThis.fetch = original;
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The request body as JSON. */
export function jsonBody(request: SeenRequest): Record<string, unknown> {
  return JSON.parse(request.body) as Record<string, unknown>;
}

/** Names of the tools a request offers, from a `tools: [{ function: { name } }]` body. */
export function toolNames(body: Record<string, unknown>): string[] {
  return Array.isArray(body.tools) ? (body.tools as { function: { name: string } }[]).map((tool) => tool.function.name) : [];
}
