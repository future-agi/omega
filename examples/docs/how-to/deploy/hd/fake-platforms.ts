import { markTestFetch } from "@omega/core/testing";
// Test plumbing, never shown on a page: stand-ins for the Telegram Bot API, the Slack Web API and the
// WhatsApp Cloud API. `installPlatformFake()` puts a `fetch` on `globalThis` that answers those three
// hosts the way the real APIs do, records each call, and hands every other URL to the `fetch` that was
// there before (the model replay, or the network guard). The gateway's adapters and the Telegram
// poller keep the `fetch` they were built with, so install the fake before the code under test
// builds them.

export interface PlatformCall {
  readonly host: "api.telegram.org" | "slack.com" | "graph.facebook.com";
  readonly method: string;
  readonly body: Record<string, unknown> | undefined;
  /** The authorization header's scheme and token, when one was sent. */
  readonly authorization: string | undefined;
}

export interface TelegramMessage {
  readonly from: number;
  readonly username: string;
  readonly text: string;
}

export interface PlatformFake {
  readonly calls: PlatformCall[];
  /** Queue a private Telegram message for the next getUpdates. */
  telegram(message: TelegramMessage): void;
  /** The text of every Telegram sendMessage so far. */
  telegramSent(): string[];
  /** Wait until `count` calls to `method` have been made, or fail after `ms`. */
  waitFor(method: string, count: number, ms?: number): Promise<void>;
  /** Put back the fetch that was installed before. */
  restore(): void;
}

const HOSTS = new Set(["api.telegram.org", "slack.com", "graph.facebook.com"]);

export function installPlatformFake(): PlatformFake {
  const previous = globalThis.fetch;
  const calls: PlatformCall[] = [];
  const queue: { update_id: number; message: unknown }[] = [];
  let updateId = 0;
  let messageId = 500;

  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!HOSTS.has(url.hostname)) return previous(input, init);
    const host = url.hostname as PlatformCall["host"];
    const method = url.pathname.split("/").pop() ?? "";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const authorization = new Headers(init?.headers).get("authorization") ?? undefined;
    calls.push({ host, method, body, authorization });
    if (host === "slack.com") return Response.json({ ok: true, ts: `1700000000.${String(calls.length).padStart(6, "0")}` });
    if (host === "graph.facebook.com") return Response.json({ messages: [{ id: `wamid.out-${calls.length}` }] });
    if (method === "getMe") return Response.json({ ok: true, result: { id: 1, is_bot: true, username: "demo_bot" } });
    if (method === "getUpdates") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const ready = queue.filter((update) => update.update_id >= offset);
      if (ready.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json({ ok: true, result: ready });
    }
    if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: messageId++ } });
    return Response.json({ ok: true, result: true });
  };
  globalThis.fetch = markTestFetch(fake as typeof fetch);

  return {
    calls,
    telegram({ from, username, text }) {
      updateId += 1;
      queue.push({
        update_id: updateId,
        message: { message_id: 10 + updateId, from: { id: from, username }, chat: { id: from, type: "private" }, text }
      });
    },
    telegramSent: () =>
      calls.filter((call) => call.host === "api.telegram.org" && call.method === "sendMessage").map((call) => String(call.body?.text)),
    async waitFor(method, count, ms = 5_000) {
      const started = Date.now();
      while (calls.filter((call) => call.method === method).length < count) {
        if (Date.now() - started > ms) throw new Error(`timed out waiting for ${count} ${method} call(s)`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    restore() {
      globalThis.fetch = previous;
    }
  };
}
