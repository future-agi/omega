import { markTestFetch } from "@omega/core/testing";
/**
 * Stand-ins for the messaging platforms' HTTP APIs, for the tests of the channel pages.
 *
 * The adapters in `@omega/gateway` call fixed URLs (api.telegram.org, slack.com/api,
 * graph.facebook.com) with the `fetch` they were built with, which is the global `fetch` unless the
 * code passes one. `withPlatformApis` swaps the global `fetch` for one that answers those three hosts
 * in each platform's own response format, records every call, and hands every other URL to the
 * `fetch` that was installed before: the model replay (`withReplay` from `@omega/core/testing`), or the network
 * guard. So a page's example builds its adapter exactly as a reader would, and no request leaves
 * the machine.
 *
 * The adapters catch their own errors and report `success: false`, so a call that nothing answered
 * fails quietly. Tests therefore assert on `calls`, never only on what `main()` returned.
 */

/** One request an adapter sent to a platform API. */
export interface PlatformCall {
  readonly platform: "telegram" | "slack" | "whatsapp";
  readonly method: string;
  /** The API method: `sendMessage`, `chat.postMessage`, `messages`, ... */
  readonly api: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

/** How the stand-ins answer. Every field is optional. */
export interface PlatformFakeOptions {
  /** Telegram updates `getUpdates` hands out, oldest first, each once. */
  readonly telegramUpdates?: readonly unknown[];
  /** `getMe` refuses the token (Telegram's 401 body). */
  readonly telegramRejectToken?: boolean;
  /** How many `getUpdates` calls answer `ok: false` (409 Conflict) before updates flow. */
  readonly telegramConflicts?: number;
  /** `editMessageText` / `chat.update` answer `ok: false`, as on a rate limit. */
  readonly failEdits?: boolean;
  /** Every send answers with the platform's error body. */
  readonly failSends?: boolean;
  /** Awaited before each call is answered, so a test can hold a platform call open. */
  readonly hold?: (call: PlatformCall) => Promise<void> | void;
}

const HOSTS: Readonly<Record<string, PlatformCall["platform"]>> = {
  "api.telegram.org": "telegram",
  "slack.com": "slack",
  "graph.facebook.com": "whatsapp"
};

function readHeaders(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    out[key] = key === "authorization" && value.length > 0 ? `${value.split(" ")[0]} <redacted>` : value;
  });
  return out;
}

/** A `fetch` that answers the three platform hosts and delegates the rest to `fallback`. */
export function createPlatformFetch(fallback: typeof fetch, options: PlatformFakeOptions = {}) {
  const calls: PlatformCall[] = [];
  const updates = [...(options.telegramUpdates ?? [])];
  let conflicts = options.telegramConflicts ?? 0;
  let nextId = 100;

  const answer = (call: PlatformCall): unknown => {
    if (call.platform === "telegram") {
      if (call.api === "getMe") {
        return options.telegramRejectToken === true
          ? { ok: false, error_code: 401, description: "Unauthorized" }
          : { ok: true, result: { id: 1, is_bot: true, username: "omega_docs_bot" } };
      }
      if (call.api === "getUpdates") {
        if (conflicts > 0) {
          conflicts -= 1;
          return { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" };
        }
        const batch = updates.splice(0);
        return { ok: true, result: batch };
      }
      if (call.api === "editMessageText" && options.failEdits === true) {
        return { ok: false, error_code: 429, description: "Too Many Requests: retry after 3" };
      }
      if (call.api === "sendMessage" && options.failSends === true) {
        return { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" };
      }
      if (call.api === "sendChatAction") return { ok: true, result: true };
      nextId += 1;
      return { ok: true, result: { message_id: call.api === "editMessageText" ? call.body.message_id : nextId } };
    }
    if (call.platform === "slack") {
      if (call.api === "chat.update" && options.failEdits === true) return { ok: false, error: "ratelimited" };
      if (options.failSends === true) return { ok: false, error: "channel_not_found" };
      nextId += 1;
      const ts = call.api === "chat.update" ? String(call.body.ts) : `1758700000.000${nextId}`;
      return { ok: true, channel: call.body.channel, ts };
    }
    if (options.failSends === true) {
      return { error: { message: "(#131047) Re-engagement message", type: "OAuthException", code: 131047 } };
    }
    nextId += 1;
    return {
      messaging_product: "whatsapp",
      contacts: [{ input: call.body.to, wa_id: call.body.to }],
      messages: [{ id: `wamid.docs${nextId}` }]
    };
  };

  const platformFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const platform = HOSTS[url.hostname];
    if (platform === undefined) return fallback(input, init);
    const raw = typeof init?.body === "string" ? init.body : "";
    const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
    const call: PlatformCall = {
      platform,
      method: (init?.method ?? "GET").toUpperCase(),
      api: segments.at(-1) ?? "",
      url: platform === "telegram" ? url.href.replace(/\/bot[^/]+\//, "/bot<token>/") : url.href,
      headers: readHeaders(init),
      body: raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {}
    };
    calls.push(call);
    await options.hold?.(call);
    return Response.json(answer(call));
  };

  return { fetch: platformFetch as typeof fetch, calls };
}

/**
 * Run `run` with the global `fetch` answering the platform APIs, then put the previous `fetch` back.
 * Build adapters inside `run` (in the example's `main()`), so they pick up this `fetch`.
 */
export async function withPlatformApis<T>(
  run: () => Promise<T>,
  options: PlatformFakeOptions = {}
): Promise<{ readonly result: T; readonly calls: readonly PlatformCall[] }> {
  const previous = globalThis.fetch;
  const fake = createPlatformFetch(previous, options);
  globalThis.fetch = markTestFetch(fake.fetch);
  try {
    const result = await run();
    return { result, calls: fake.calls };
  } finally {
    globalThis.fetch = previous;
  }
}

/** Wait until `check` holds, polling the event loop; fails after `timeoutMs`. */
export async function eventually(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
