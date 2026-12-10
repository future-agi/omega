/**
 * A stand-in for the model vendor, for the tests of the realtime pages.
 *
 * `withStandInModel(modelIds, answer, run)` replaces `globalThis.fetch` while `run` runs. Each request
 * to the vendor behind one of `modelIds` is shown to `answer(view, n, modelId)`, which returns the reply for that turn
 * (text or tool calls), or `"hold"` to keep the request open until its abort signal fires, as a long
 * answer that a caller interrupts would be. Replies are served in the vendor's own wire format
 * (`vendorReply`), so the real provider code parses them. Loopback requests pass through; anything
 * else fails the test. No key, no network.
 */
import { AssertionError } from "node:assert";
import {
  isLoopbackHost,
  type ModelRequestView,
  type RecordedRequest,
  type ReplyOptions,
  type SseEvent,
  vendorEndpoint,
  vendorReply,
  viewRequest,
  markTestFetch
} from "@omega/core/testing";

/** The reply for one request, or `"hold"` to leave it open until it is aborted. */
export type Answer = (view: ModelRequestView, n: number, modelId: string) => ReplyOptions | "hold";

function eventStream(events: readonly SseEvent[]): string {
  return events
    .map((e) => `${e.event !== undefined ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
    .join("");
}

/** The text of the last user message a request carried. */
export function lastUserText(view: ModelRequestView): string {
  return view.messages.filter((message) => message.role === "user").at(-1)?.text ?? "";
}

export async function withStandInModel<T>(
  modelIds: string | readonly string[],
  answer: Answer,
  run: () => Promise<T>,
  options: { readonly onRequest?: (view: ModelRequestView, n: number, modelId: string) => void } = {}
): Promise<{ readonly result: T; readonly requests: readonly (RecordedRequest & { modelId: string })[] }> {
  const routes = (typeof modelIds === "string" ? [modelIds] : modelIds).map((modelId) => {
    const url = new URL(vendorEndpoint(modelId).url);
    return { modelId, key: url.origin + url.pathname };
  });
  const requests: (RecordedRequest & { modelId: string })[] = [];
  const failures: string[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const target = new URL(url);
    if (isLoopbackHost(target.hostname)) return previous(input, init);
    const n = requests.length + 1;
    const route = routes.find((candidate) => candidate.key === target.origin + target.pathname);
    if (route === undefined) {
      failures.push(`request ${n} went to ${url}, not to ${routes.map((r) => r.modelId).join(" or ")}`);
      throw new AssertionError({ message: `Stand-in model: ${failures.at(-1)}` });
    }
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = (raw.length > 0 ? JSON.parse(raw) : {}) as Record<string, unknown>;
    const view = viewRequest(url, body);
    requests.push({ method: (init?.method ?? "POST").toUpperCase(), url, headers: {}, body, view, modelId: route.modelId });
    options.onRequest?.(view, n, route.modelId);
    const reply = answer(view, n, route.modelId);
    if (reply === "hold") {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) return reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    const response = vendorReply(route.modelId, { id: String(n).padStart(2, "0"), ...reply });
    if (view.stream) {
      return new Response(eventStream(response.sse ?? []), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify(response.json), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  let result: T;
  try {
    result = await run();
  } finally {
    globalThis.fetch = previous;
  }
  if (failures.length > 0) throw new AssertionError({ message: `Stand-in model failed:\n- ${failures.join("\n- ")}` });
  return { result, requests };
}
