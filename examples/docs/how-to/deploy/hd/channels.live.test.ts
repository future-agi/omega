// The messaging pages, live, on the real platforms. Each test needs that platform's credentials and
// is skipped until they are set; each sends a real message.
//
//   - Run a Telegram bot: `omega gateway --platform telegram --allow <id> --backend echo` with a real
//     TELEGRAM_BOT_TOKEN long-polls Telegram and prints that it is live, then stops on SIGTERM.
//   - Put an agent in Slack: the page's server, started as the page does, gets one Slack event signed
//     with the real SLACK_SIGNING_SECRET and answers 202 accepted at once; the agent then answers on
//     OpenAI in the background and posts the answer to SLACK_TEST_CHANNEL_ID with the real SLACK_BOT_TOKEN.
//     The test waits for Slack's answer to that post before it stops the server.
//
//   OMEGA_DOCS_LIVE=1 TELEGRAM_BOT_TOKEN=... TELEGRAM_TEST_CHAT_ID=... \
//   OPENAI_API_KEY=... SLACK_BOT_TOKEN=... SLACK_SIGNING_SECRET=... SLACK_TEST_CHANNEL_ID=... \
//     node --import tsx --test examples/docs/how-to/deploy/hd/channels.live.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { REPO_ROOT, keySkip } from "../../../_shared/live-command.ts";

function start(command: string, args: string[], env: Record<string, string>) {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  const child = spawn(command, args, { cwd: REPO_ROOT, env: childEnv });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  return { child, exited, output: () => out };
}

test("Telegram: omega gateway goes live on the real Bot API and stops cleanly", { skip: keySkip("TELEGRAM_BOT_TOKEN", "TELEGRAM_TEST_CHAT_ID") }, async () => {
  const bot = start("node", ["packages/cli/dist/index.js", "gateway", "--platform", "telegram", "--allow", process.env.TELEGRAM_TEST_CHAT_ID!, "--backend", "echo"], {});
  for (let i = 0; i < 100 && !/live on telegram/.test(bot.output()); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  bot.child.kill("SIGTERM");
  const code = await bot.exited;
  process.stdout.write(bot.output());
  assert.match(bot.output(), /✓ live on telegram as echo/);
  assert.equal(code, 0);
});

// Preloaded into the page's server: prints whether Slack accepted each chat.postMessage (never a token or the text),
// because the 202 comes before the background turn posts its answer.
const POST_TAP = `data:text/javascript,${encodeURIComponent(`
const next = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const res = await next(input, init);
  const url = input instanceof Request ? input.url : String(input);
  if (url.endsWith("/chat.postMessage")) {
    const json = await res.clone().json().catch(() => ({}));
    process.stdout.write("live-tap: chat.postMessage ok=" + (json.ok === true) + "\\n");
  }
  return res;
};`)}`;

test("Slack: a signed event is answered on OpenAI and posted to the test channel", { skip: keySkip("OPENAI_API_KEY", "SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET", "SLACK_TEST_CHANNEL_ID") }, async () => {
  const port = "18080";
  const server = start("node", ["--import", POST_TAP, "--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/how-to/deploy/hd/put-an-agent-in-slack-or-whatsapp.ts"], { PORT: port, ALLOWED_USERS: "slack:U0OMEGALIVE" });
  try {
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const body = JSON.stringify({
      type: "event_callback",
      event_id: `Ev${Date.now()}`,
      event: { type: "message", user: "U0OMEGALIVE", text: "Is the API up? Answer in one sentence.", channel: process.env.SLACK_TEST_CHANNEL_ID, channel_type: "channel", ts: `${Date.now() / 1000}` }
    });
    const ts = `${Math.floor(Date.now() / 1000)}`;
    const signature = `v0=${createHmac("sha256", process.env.SLACK_SIGNING_SECRET!).update(`v0:${ts}:${body}`).digest("hex")}`;
    const response = await fetch(`http://127.0.0.1:${port}/gateway/slack/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": signature },
      body
    });
    const result = (await response.json()) as { ok: boolean; status: string };
    process.stdout.write(`slack message ${response.status} ${JSON.stringify(result)}\n`);
    assert.equal(response.status, 202);
    assert.equal(result.status, "accepted");
    const done = /live-tap: chat\.postMessage ok=(true|false)|\[omega-gateway\] slack: background delivery failed/;
    for (let i = 0; i < 600 && !done.test(server.output()); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    process.stdout.write(server.output());
    assert.match(server.output(), /live-tap: chat\.postMessage ok=true/, "the answer was posted to the test channel");
  } finally {
    server.child.kill("SIGTERM");
    await server.exited;
  }
});
