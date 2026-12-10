// "Run a messaging bot as a service" against the REAL Telegram Bot API: the token is checked with
// getMe, then the built CLI's `omega gateway --platform telegram` answers one message, and its reply
// is delivered by Telegram to your private chat with the bot. It needs a bot token from BotFather and
// your own Telegram user id (the id of your private chat with the bot; press Start in that chat first,
// or Telegram refuses to let the bot write to you). Telegram does not charge for this.
//
//   OMEGA_DOCS_LIVE=1 TELEGRAM_BOT_TOKEN=... TELEGRAM_TEST_CHAT_ID=... \
//     node --import tsx --test examples/docs/deploy/gateway-bot/bot.telegram.live.test.ts
//
// A bot cannot message itself, so the incoming message is handed to the gateway by _shared/telegram-relay.mjs
// in place of getUpdates; every call the gateway makes back to Telegram is real. The model is the
// scripted local endpoint the keyless test uses, so the Telegram keys are the only thing needed.
// Without them every test here is skipped with KEY-PENDING.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { networkGuardInstalled } from "@omega/core/testing";
import { startModelEndpoint } from "../web-gui/model-endpoint.ts";
import { runBot } from "./run-bot.ts";

const token = process.env.TELEGRAM_BOT_TOKEN ?? "";
const chat = process.env.TELEGRAM_TEST_CHAT_ID ?? "";
const skip =
  process.env.OMEGA_DOCS_LIVE !== "1"
    ? "set OMEGA_DOCS_LIVE=1 to call the Telegram Bot API"
    : token === "" || chat === ""
      ? "KEY-PENDING: set TELEGRAM_BOT_TOKEN and TELEGRAM_TEST_CHAT_ID"
      : networkGuardInstalled()
        ? "the snippet runner blocks the network; run this file with node --import tsx --test"
        : undefined;
const RELAY = join(import.meta.dirname, "../../_shared/telegram-relay.mjs");

test("getMe answers for the token: it is a bot", { skip }, async () => {
  const response = await fetch(`https://api.telegram.org/bot${token}/getMe`);
  const reply = (await response.json()) as { ok: boolean; result?: { is_bot: boolean; username: string } };
  process.stdout.write(`getMe: ${response.status} ok=${reply.ok} bot=@${reply.result?.username ?? "?"}\n`);
  assert.equal(reply.ok, true, "Telegram accepted the token");
  assert.equal(reply.result?.is_bot, true);
});

test("omega gateway replies in your chat through the real Bot API", { skip }, async () => {
  const marker = `omega-docs-${randomBytes(3).toString("hex")}`;
  const endpoint = await startModelEndpoint(() => `Omega gateway live check ${marker}: this reply came through the Bot API.`);
  const root = await mkdtemp(join(tmpdir(), "omega-gateway-telegram-"));
  try {
    const workdir = join(root, "bot");
    await mkdir(workdir);
    await mkdir(join(root, "home"));
    const logFile = join(root, "telegram.jsonl");
    const run = await runBot({
      args: ["--platform", "telegram", "--allow", chat, "--backend", "gateway"],
      cwd: workdir,
      home: join(root, "home"),
      logFile,
      preload: RELAY,
      updates: [{ from: Number(chat), text: "Live check from the Omega docs test." }],
      env: {
        TELEGRAM_BOT_TOKEN: token,
        OMEGA_MODEL_BASE_URL: endpoint.baseUrl,
        OMEGA_MODEL: "my-model",
        FAKE_TELEGRAM_ALLOW: new URL(endpoint.baseUrl).origin
      }
    });
    const calls = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as {
      method?: string; status?: number; ok?: boolean; message_id?: number; description?: string; body?: { chat_id?: number | string };
    });
    for (const call of calls) {
      if (call.method === undefined || call.method === "getUpdates") continue;
      process.stdout.write(`${call.method}: ${call.status} ok=${call.ok}${call.message_id !== undefined ? ` message_id=${call.message_id}` : ""}${call.description ? ` (${call.description})` : ""}\n`);
    }
    process.stdout.write(`exit ${run.code}; sent: ${run.sent.map((m) => JSON.stringify(m.text)).join(" ")}\n`);
    assert.equal(run.code, 0, run.output);
    const sends = calls.filter((call) => call.method === "sendMessage");
    assert.equal(sends.length, 1, run.output);
    assert.equal(String(sends[0]!.body?.chat_id), chat, "the reply went to the test chat");
    assert.equal(sends[0]!.ok, true, `Telegram accepted the reply: ${sends[0]!.description ?? ""}`);
    assert.equal(typeof sends[0]!.message_id, "number", "Telegram gave the delivered message an id");
    assert.match(run.sent[0]!.text, new RegExp(marker));
  } finally {
    await endpoint.close();
    await rm(root, { recursive: true, force: true });
  }
});
