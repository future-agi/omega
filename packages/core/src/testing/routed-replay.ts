/**
 * Wire replay by content instead of by order, for agents whose model calls overlap.
 *
 * `withReplay` answers the n-th request with the n-th recorded exchange. When two agents run in the same
 * workflow superstep, or several society lanes or fan-out branches run at once, the order in which their
 * requests reach `fetch` is not part of any contract. Here each request is answered by `answer(view)`,
 * which reads what the model was shown (the system prompt, the messages, the tool results) and returns
 * that turn's reply. The reply is served in the vendor's own wire format by `vendorReply`, as an event
 * stream when the provider asked for one, so the real provider code parses it exactly as it parses the
 * vendor's responses. No key, no network.
 */
import { AssertionError } from "node:assert";
import { isLoopbackHost } from "./network-guard.js";
import { markOfflineTestFetch } from "../test-fetch-mark.js";
import { eventStreamText, recordReplayRequest, viewRequest, type ModelRequestView, type RecordedRequest } from "./replay-fetch.js";
import { vendorEndpoint, vendorReply, type ReplyOptions } from "./wire-replies.js";

/** A vendor error instead of a reply: the HTTP status and the message in the error body. */
export interface ErrorReply {
  /** The HTTP status, such as 429 or 500. */
  readonly status: number;
  /** The message in the vendor's error body. */
  readonly message: string;
}

/** Picks the reply for one request from what the model was shown on it. Throw to fail the run. */
export type Responder = (view: ModelRequestView) => ReplyOptions | ErrorReply;

/**
 * Run `run` with `globalThis.fetch` answering every request to `modelId`'s vendor through `answer`, then
 * put `fetch` back. Fails when a request goes to another URL, has a body that is not JSON, or `answer`
 * throws, even if the run swallowed the error. Returns the run's result and every request in arrival
 * order, recorded as `withReplay` records them (credential headers redacted).
 */
export async function withRoutedReplay<T>(
  modelId: string,
  answer: Responder,
  run: () => Promise<T>
): Promise<{ readonly result: T; readonly requests: readonly RecordedRequest[] }> {
  const endpoint = new URL(vendorEndpoint(modelId).url);
  const requests: RecordedRequest[] = [];
  const failures: string[] = [];
  const previous = globalThis.fetch;

  // Marked as an offline replay, so a provider built with no `fetch` inside `run` calls it, without the stand-in warning
  // (test-fetch-mark.ts).
  globalThis.fetch = markOfflineTestFetch((async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const target = new URL(url);
    if (isLoopbackHost(target.hostname)) return previous(input, init);
    const raw = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.text() : "";
    const n = requests.length + 1; // after the await, so overlapping requests get distinct numbers
    if (target.origin + target.pathname !== endpoint.origin + endpoint.pathname) {
      failures.push(`request ${n} went to ${url}, not ${endpoint.href}`);
      throw new AssertionError({ message: `Routed replay: ${failures.at(-1)}` });
    }
    const { problem, ...request } = recordReplayRequest(input, init, raw, n);
    if (problem !== undefined) {
      failures.push(problem);
      throw new AssertionError({ message: `Routed replay: ${problem}` });
    }
    const view = viewRequest(url, request.body);
    requests.push({ ...request, view });
    let reply: ReplyOptions | ErrorReply;
    try {
      reply = answer(view);
    } catch (error) {
      failures.push(`request ${n}: ${(error as Error).message}`);
      throw error;
    }
    if ("status" in reply) {
      const error = { error: { message: reply.message, type: "server_error" } };
      return new Response(JSON.stringify(error), { status: reply.status, headers: { "content-type": "application/json" } });
    }
    const response = vendorReply(modelId, { id: String(n).padStart(2, "0"), ...reply });
    if (view.stream) {
      return new Response(eventStreamText(response.sse ?? []), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify(response.json), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);

  let result: T;
  try {
    result = await run();
  } finally {
    globalThis.fetch = previous;
  }
  if (failures.length > 0) throw new AssertionError({ message: `Routed replay failed:\n- ${failures.join("\n- ")}` });
  return { result, requests };
}

/** The text of the last user message a request carried. */
export function lastUserText(view: ModelRequestView): string {
  return view.messages.filter((message) => message.role === "user").at(-1)?.text ?? "";
}
