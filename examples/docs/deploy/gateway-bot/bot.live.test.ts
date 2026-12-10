// "Run a messaging bot as a service" on a real model: the built CLI's `omega gateway --backend gateway`
// answers from a local Ollama, is stopped with SIGTERM, and after the restart in the same directory the
// model still knows what you wrote before. Telegram is the in-process fake Bot API that the keyless
// test uses, because a real bot needs a BotFather token.
//
//   OMEGA_DOCS_LIVE_OLLAMA=qwen2.5:0.5b node --import tsx --test examples/docs/deploy/gateway-bot/bot.live.test.ts
//
// OLLAMA_HOST overrides the server address (default http://127.0.0.1:11434).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ARGS } from "./check.ts";
import { runBot } from "./run-bot.ts";

const model = process.env.OMEGA_DOCS_LIVE_OLLAMA ?? "";
const host = (process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
const up = model !== "" && (await fetch(`${host}/api/tags`).then((r) => r.ok, () => false));
const skip = model === "" ? "set OMEGA_DOCS_LIVE_OLLAMA=<model> to use a local Ollama" : !up ? `no Ollama server at ${host}` : undefined;

test("the bot answers from a real model, stops cleanly, and resumes the conversation after a restart", { skip }, async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-gateway-live-"));
  try {
    const workdir = join(root, "bot");
    await mkdir(workdir);
    await mkdir(join(root, "home"));
    const env = { OMEGA_MODEL_BASE_URL: `${host}/v1`, OMEGA_MODEL: model, OMEGA_MODEL_API_KEY: "ollama", FAKE_TELEGRAM_ALLOW: host };
    const common = { args: ARGS, cwd: workdir, home: join(root, "home"), env };

    const first = await runBot({ ...common, logFile: join(root, "telegram-1.jsonl"), updates: [{ from: 42, text: "Remember this: my order number is 1042." }] });
    const second = await runBot({ ...common, logFile: join(root, "telegram-2.jsonl"), updates: [{ from: 42, text: "What is my order number? Reply with the number only." }] });

    process.stdout.write(`model: Ollama ${model}\n`);
    for (const [label, run] of [["run 1", first], ["run 2, same directory", second]] as const) {
      process.stdout.write(`${label}: exit ${run.code}; replied: ${run.sent.map((m) => JSON.stringify(m.text)).join(" ")}\n`);
    }
    assert.equal(first.code, 0, first.output);
    assert.equal(second.code, 0, second.output);
    assert.match(first.output, /omega gateway — stopped\./);
    assert.equal(first.sent.length, 1);
    assert.equal(second.sent.length, 1);
    assert.match(second.sent[0]!.text, /1042/, "the restarted bot showed the model the earlier message");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
