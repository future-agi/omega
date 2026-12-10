// Runs each step of "Run a messaging bot as a service" with the built CLI, against a fake Telegram Bot
// API (cookbook 64's preload) and a scripted model endpoint on 127.0.0.1: no token, no key, no network.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readMemoryStoreText } from "../../../../packages/cli/src/memory-store-reader.test-helper.ts";

import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startModelEndpoint, userMessages, type ModelEndpoint } from "../web-gui/model-endpoint.ts";
import { ARGS, main } from "./check.ts";
import { runBot } from "./run-bot.ts";

interface Fixture {
  readonly root: string;
  readonly workdir: string;
  readonly home: string;
  readonly endpoint: ModelEndpoint;
  readonly env: Record<string, string>;
  close(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "omega-gateway-test-"));
  const workdir = join(root, "bot");
  const home = join(root, "home");
  await mkdir(workdir);
  await mkdir(home);
  const endpoint = await startModelEndpoint((request) => `seen: ${userMessages(request).join(" | ")}`);
  return {
    root,
    workdir,
    home,
    endpoint,
    env: { OMEGA_MODEL_BASE_URL: endpoint.baseUrl, OMEGA_MODEL: "my-model", FAKE_TELEGRAM_ALLOW: new URL(endpoint.baseUrl).origin },
    close: async () => {
      await endpoint.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

test("step 1: with --backend gateway the operator's message reaches the endpoint; a stranger's does not", async () => {
  const f = await fixture();
  try {
    const log = join(f.root, "telegram.jsonl");
    const run = await runBot({
      args: ARGS, cwd: f.workdir, home: f.home, env: f.env, logFile: log,
      updates: [{ from: 42, text: "hello" }, { from: 99, text: "let me in" }]
    });
    assert.equal(run.code, 0);
    assert.match(run.output, /✓ live on telegram as my-model · allowlist: 42/);
    assert.deepEqual(run.sent, [{ chat: 42, text: "seen: hello" }]);
    assert.equal(f.endpoint.requests.length, 1);
    assert.equal(f.endpoint.requests[0]?.model, "my-model");
    assert.doesNotMatch(readFileSync(log, "utf8"), /"blocked"/, "the bot reached nothing but Telegram and the endpoint");
  } finally {
    await f.close();
  }
});

test("step 2: the conversation is kept under .omega/ in the working directory, and a stranger's text is not", async () => {
  const f = await fixture();
  try {
    await runBot({
      args: ARGS, cwd: f.workdir, home: f.home, env: f.env, logFile: join(f.root, "telegram.jsonl"),
      updates: [{ from: 42, text: "My order number is 1042." }, { from: 99, text: "secret stranger text" }]
    });
    const state = await readdir(join(f.workdir, ".omega"));
    assert.ok(state.includes("chat-memory.json"));
    assert.ok(state.includes("chat-sessions.v2"));
    const memory = readMemoryStoreText(join(f.workdir, ".omega/chat-memory.json"));
    assert.match(memory, /My order number is 1042\./);
    assert.doesNotMatch(memory, /secret stranger text/);
    assert.equal(existsSync(join(f.home, ".omega/chat-memory.json")), false, "state follows the working directory, not HOME");
  } finally {
    await f.close();
  }
});

test("step 3: SIGTERM and SIGINT both stop polling, print the stop line and exit 0", async () => {
  const f = await fixture();
  try {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const run = await runBot({ args: ARGS, cwd: f.workdir, home: f.home, env: f.env, logFile: join(f.root, `${signal}.jsonl`), signal });
      assert.equal(run.code, 0, signal);
      assert.match(run.output, /omega gateway — stopped\./);
    }
  } finally {
    await f.close();
  }
});

test("step 4: a restart in the same directory resumes the conversation; --new-session starts a fresh one", async () => {
  const f = await fixture();
  try {
    const common = { args: ARGS, cwd: f.workdir, home: f.home, env: f.env };
    await runBot({ ...common, logFile: join(f.root, "1.jsonl"), updates: [{ from: 42, text: "My order number is 1042." }] });
    const second = await runBot({ ...common, logFile: join(f.root, "2.jsonl"), updates: [{ from: 42, text: "What is my order number?" }] });
    assert.deepEqual(second.sent, [{ chat: 42, text: "seen: My order number is 1042. | What is my order number?" }]);
    assert.deepEqual(
      userMessages(f.endpoint.requests[1]!),
      ["My order number is 1042.", "What is my order number?"],
      "the second run's model call carries the first run's message"
    );
    const fresh = await runBot({
      ...common, args: [...ARGS, "--new-session"], logFile: join(f.root, "3.jsonl"), updates: [{ from: 42, text: "Hello again." }]
    });
    assert.deepEqual(fresh.sent, [{ chat: 42, text: "seen: Hello again." }]);
  } finally {
    await f.close();
  }
});

test("several users: each sender in a group, and each DM, is its own conversation, resumed after a restart", async () => {
  const f = await fixture();
  try {
    const args = ["--platform", "telegram", "--allow", "42", "--allow", "43", "--backend", "gateway"];
    const group = { id: -1001, type: "supergroup" } as const;
    const common = { args, cwd: f.workdir, home: f.home, env: f.env };
    const first = await runBot({
      ...common, logFile: join(f.root, "1.jsonl"),
      updates: [
        { from: 42, chat: group, text: "My name is Ana." },
        { from: 43, chat: group, text: "My name is Bo." },
        { from: 42, chat: group, text: "What is my name?" },
        { from: 42, text: "Hello in private." }
      ]
    });
    assert.equal(first.code, 0);
    assert.match(first.output, /✓ live on telegram as my-model · allowlist: 42, 43/);
    assert.deepEqual(first.sent, [
      { chat: -1001, text: "seen: My name is Ana." },
      { chat: -1001, text: "seen: My name is Bo." },
      { chat: -1001, text: "seen: My name is Ana. | What is my name?" },
      { chat: 42, text: "seen: Hello in private." }
    ]);
    const second = await runBot({ ...common, logFile: join(f.root, "2.jsonl"), updates: [{ from: 43, chat: group, text: "And mine?" }] });
    assert.deepEqual(second.sent, [{ chat: -1001, text: "seen: My name is Bo. | And mine?" }]);
  } finally {
    await f.close();
  }
});

test("refusals: --allow-all, --session with two ids, no token and a rejected token each exit 1 before any model call", async () => {
  const f = await fixture();
  try {
    const everyone = await runBot({
      args: ["--platform", "telegram", "--allow-all", "--backend", "gateway"],
      cwd: f.workdir, home: f.home, env: f.env, logFile: join(f.root, "all.jsonl")
    });
    assert.equal(everyone.code, 1);
    assert.match(everyone.output, /✗ --allow-all is refused: every admitted message runs the chat agent's tools in this working directory/);
    assert.equal(existsSync(join(f.root, "all.jsonl")), false, "the bot did not contact Telegram");

    const twoIds = await runBot({
      args: ["--platform", "telegram", "--allow", "42", "--allow", "43", "--session", "mine", "--backend", "gateway"],
      cwd: f.workdir, home: f.home, env: f.env, logFile: join(f.root, "two.jsonl")
    });
    assert.equal(twoIds.code, 1);
    assert.match(twoIds.output, /--session names one saved chat session, but 2 user ids are allowed \(42, 43\)/);

    const noToken = await runBot({ args: ARGS, cwd: f.workdir, home: f.home, env: { ...f.env, TELEGRAM_BOT_TOKEN: "" }, logFile: join(f.root, "none.jsonl") });
    assert.equal(noToken.code, 1);
    assert.match(noToken.output, /✗ set TELEGRAM_BOT_TOKEN/);

    const rejected = await runBot({ args: ARGS, cwd: f.workdir, home: f.home, env: { ...f.env, FAKE_TELEGRAM_REJECT: "1" }, logFile: join(f.root, "rejected.jsonl") });
    assert.equal(rejected.code, 1);
    assert.match(rejected.output, /✗ couldn't connect — check TELEGRAM_BOT_TOKEN/);
    assert.equal(f.endpoint.requests.length, 0);
  } finally {
    await f.close();
  }
});

test("a failed model call is answered in the chat without the error text, which stays in the terminal; the bot keeps running", async () => {
  const f = await fixture();
  try {
    // The endpoint is not reachable from the bot: FAKE_TELEGRAM_ALLOW is left out, so the fake blocks it.
    const env = { OMEGA_MODEL_BASE_URL: f.env.OMEGA_MODEL_BASE_URL!, OMEGA_MODEL: "my-model" };
    const run = await runBot({ args: ARGS, cwd: f.workdir, home: f.home, env, logFile: join(f.root, "fail.jsonl"), updates: [{ from: 42, text: "hello" }] });
    assert.equal(run.sent.length, 1);
    assert.equal(run.sent[0]!.text, "Message failed.");
    assert.doesNotMatch(run.sent[0]!.text, /127\.0\.0\.1/);
    assert.match(run.output, /  ✗ turn failed: Message failed\.\n    Use \/model to choose another model\.\n    Details withheld\.\n    \[TUI-TURN-001\]\n/);
    assert.match(run.output, /↳ replied to 42/);
    assert.equal(run.code, 0, "it was still polling until the SIGTERM");
  } finally {
    await f.close();
  }
});

test("check: main() prints two runs, the second answering from the resumed conversation", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.ok(lines.includes('sent to 42: I have 2 message(s) from you. The first: "My order number is 1042.".'));
});
