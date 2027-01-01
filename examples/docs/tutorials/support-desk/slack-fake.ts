// Test plumbing for step 5: a stand-in for the Slack Web API, and a client that signs requests the
// way Slack does. Nothing here reaches slack.com.
import { hmacSha256Hex, SLACK_SIGNATURE_HEADER, SLACK_TIMESTAMP_HEADER } from "@future-agi/omega-gateway";

import { markTestFetch } from "@future-agi/omega-core/testing";
/** One `chat.postMessage` call the desk made. */
export interface SlackPost {
  readonly authorization: string | undefined;
  readonly channel: string;
  readonly text: string;
}

/**
 * Run `run` with the global `fetch` answering https://slack.com/api/* the way Slack does, and
 * handing every other URL to the `fetch` installed before (the model replay, or loopback).
 * Build the Slack adapter inside `run`: it keeps the `fetch` it was built with.
 */
export async function withFakeSlack<T>(run: () => Promise<T>): Promise<{ result: T; posts: SlackPost[] }> {
  const previous = globalThis.fetch;
  const posts: SlackPost[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "slack.com") return previous(input, init);
    const body = JSON.parse(String(init?.body ?? "{}")) as { channel: string; text: string };
    const authorization = new Headers(init?.headers).get("authorization") ?? undefined;
    posts.push({ authorization, channel: body.channel, text: body.text });
    return Response.json({ ok: true, channel: body.channel, ts: `1758700000.00010${posts.length}` });
  }) as typeof fetch);
  try {
    return { result: await run(), posts };
  } finally {
    globalThis.fetch = previous;
  }
}

/** POST `payload` to `url`, signed with `signingSecret` as Slack signs it (none when undefined). */
export async function postAsSlack(url: string, payload: object, signingSecret?: string) {
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signingSecret !== undefined) {
    headers[SLACK_TIMESTAMP_HEADER] = timestamp;
    headers[SLACK_SIGNATURE_HEADER] = `v0=${hmacSha256Hex(signingSecret, `v0:${timestamp}:${rawBody}`)}`;
  }
  const response = await fetch(url, { method: "POST", headers, body: rawBody });
  return { status: response.status, body: (await response.json()) as unknown };
}

/** A Slack Events API delivery of a direct message. */
export function directMessage(user: string, channel: string, text: string, ts: string) {
  return { type: "event_callback", event: { type: "message", channel_type: "im", channel, user, text, ts } };
}
