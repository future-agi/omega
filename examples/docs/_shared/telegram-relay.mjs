/**
 * Test plumbing for deploy/gateway-bot/bot.telegram.live.test.ts, loaded into the `omega gateway` process with
 * `node --import`. It replaces `fetch` in that process and sends every Bot API call to the REAL
 * api.telegram.org, with one exception: getUpdates.
 *
 * A bot cannot send a message to itself, so a test cannot make Telegram deliver "a user wrote to the
 * bot". The first getUpdates therefore answers with the one private message in FAKE_TELEGRAM_UPDATES
 * (from your own user id, in your private chat with the bot); later ones wait and answer with nothing.
 * getUpdates is never forwarded: a real one would take the bot's pending updates from whoever else
 * polls them, and fails with 409 while the bot has a webhook. Everything the gateway sends back
 * (getMe, sendChatAction, sendMessage, editMessageText) goes to Telegram and lands in that chat.
 *
 *   FAKE_TELEGRAM_UPDATES   JSON array with one { from, text }: the message the gateway "receives"
 *   FAKE_TELEGRAM_LOG       JSONL file: one line per Bot API call, with Telegram's status, ok and
 *                           message_id. The token is part of the URL, and the Bot API URL is not included in the log entry.
 *   FAKE_TELEGRAM_ALLOW     optional URL prefix passed to the real fetch (the local model endpoint)
 *
 * The variable names are the ones run-bot.ts passes to whichever preload it loads.
 */
import { appendFileSync } from "node:fs";

const log = (entry) => appendFileSync(process.env.FAKE_TELEGRAM_LOG, `${JSON.stringify(entry)}\n`);
const updates = JSON.parse(process.env.FAKE_TELEGRAM_UPDATES ?? "[]");
const passThrough = process.env.FAKE_TELEGRAM_ALLOW;
const realFetch = globalThis.fetch;
const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
let served = false;

globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input);
  if (passThrough && url.startsWith(passThrough)) return realFetch(input, init);
  const match = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)/.exec(url);
  if (match === null) {
    log({ blocked: new URL(url).origin });
    throw new TypeError("telegram relay: blocked a request that is neither the Bot API nor the model endpoint");
  }
  const method = match[1];
  const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  if (method === "getUpdates") {
    if (!served) {
      served = true;
      const result = updates.map((update, i) => ({
        update_id: i + 1,
        message: { message_id: i + 1, date: Math.floor(Date.now() / 1000), from: { id: update.from, is_bot: false, first_name: "Docs test" }, chat: { id: update.from, type: "private" }, text: update.text }
      }));
      log({ method, served: result.length });
      return json({ ok: true, result });
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    return json({ ok: true, result: [] });
  }
  const response = await realFetch(input, init);
  const reply = await response.clone().json().catch(() => ({}));
  const messageId = typeof reply?.result === "object" && reply.result !== null ? reply.result.message_id : undefined;
  log({ method, body, status: response.status, ok: reply?.ok === true, ...(messageId !== undefined ? { message_id: messageId } : {}), ...(reply?.ok === true ? {} : { description: reply?.description }) });
  return response;
};
// Marked as a test's stand-in (the key markTestFetch from @omega/core/testing sets), so a model provider built
// with no `fetch` calls it too instead of Omega's own transport.
Object.defineProperty(globalThis.fetch, Symbol.for("omega.testing.fetch"), { value: true });
