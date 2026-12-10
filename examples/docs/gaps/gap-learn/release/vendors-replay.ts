// Routed replay across vendors, for the nightly example: a router falls back from OpenAI to
// Anthropic, so requests reach two endpoints. Each request is answered by the responder of the
// vendor it went to, from what the request shows, in that vendor's own wire format. No key and no
// network: the real provider code parses every reply.
import { AssertionError } from "node:assert";
import {
  isLoopbackHost,
  type RecordedRequest,
  type Responder,
  type SseEvent,
  vendorEndpoint,
  vendorReply,
  viewRequest,
  markTestFetch
} from "@omega/core/testing";

const stream = (events: readonly SseEvent[]) => events
  .map((e) => `${e.event !== undefined ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
  .join("");

/** Run `run` with each vendor's requests answered by its responder. Keys are model ids. */
export async function withVendorsReplay<T>(
  responders: Readonly<Record<string, Responder>>,
  run: () => Promise<T>
): Promise<{ readonly result: T; readonly requests: readonly RecordedRequest[] }> {
  const routes = Object.entries(responders).map(([modelId, answer]) => ({
    modelId, answer, endpoint: new URL(vendorEndpoint(modelId).url)
  }));
  const requests: RecordedRequest[] = [];
  const failures: string[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const target = new URL(url);
    if (isLoopbackHost(target.hostname)) return previous(input, init);
    const route = routes.find((r) => r.endpoint.origin + r.endpoint.pathname === target.origin + target.pathname);
    if (route === undefined) {
      failures.push(`request to ${url} matches no vendor`);
      throw new AssertionError({ message: failures.at(-1)! });
    }
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = (raw.length > 0 ? JSON.parse(raw) : {}) as Record<string, unknown>;
    const view = viewRequest(url, body);
    requests.push({ method: "POST", url, headers: {}, body, view });
    const reply = route.answer(view);
    if ("status" in reply) {
      const error = JSON.stringify({ error: { message: reply.message, type: "server_error" } });
      return new Response(error, { status: reply.status, headers: { "content-type": "application/json" } });
    }
    const response = vendorReply(route.modelId, { id: String(requests.length).padStart(2, "0"), ...reply });
    return view.stream
      ? new Response(stream(response.sse ?? []), { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(response.json), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    const result = await run();
    if (failures.length > 0) throw new AssertionError({ message: failures.join("\n") });
    return { result, requests };
  } finally {
    globalThis.fetch = previous;
  }
}
