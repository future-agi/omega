// Tests for "Run a Telegram bot": finding your id with a placeholder allowlist, the answered message,
// what a stranger sees, one session per sender with two allowed users, and the start-up refusals the
// page names.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main as check, runBot } from "./run-a-telegram-bot-check.ts";

async function inTempDir<T>(steps: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "omega-telegram-test-"));
  await mkdir(join(dir, "home"));
  try {
    return await steps(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("check: the placeholder run prints your id; the second run answers you", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { first, second, lines } = await check();
  assert.equal(first.code, 0);
  assert.match(first.output, /· ignored a message from non-allowlisted user 42/);
  assert.equal(first.calls.filter((c) => c.method === "sendMessage").length, 0, "a stranger gets no answer");
  assert.ok(!first.calls.some((c) => c.method === "sendChatAction"), "and does not see the typing indicator");
  assert.equal(second.code, 0);
  const sent = second.calls.filter((c) => c.method === "sendMessage");
  assert.deepEqual(sent.map((c) => [c.body?.chat_id, c.body?.text]), [["42", "Echo: hello bot"]]);
  assert.equal(typeof (sent[0]!.body as { reply_parameters?: { message_id?: number } }).reply_parameters?.message_id, "number", "the answer is a reply to the user's message");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("with no allowed id, the bot refuses to start and never calls Telegram", async () => {
  await inTempDir(async (dir) => {
    const run = await runBot(dir, ["--platform", "telegram", "--backend", "echo"], []);
    assert.equal(run.code, 1);
    assert.match(run.output, /✗ pass --allow <your-telegram-user-id>/);
    assert.deepEqual(run.calls, []);
  });
});

test("a token Telegram refuses stops the bot after getMe with couldn't connect", async () => {
  await inTempDir(async (dir) => {
    const args = ["--platform", "telegram", "--allow", "42", "--backend", "echo"];
    const run = await runBot(dir, args, [], { FAKE_TELEGRAM_REJECT: "1" });
    assert.equal(run.code, 1);
    assert.match(run.output, /couldn't connect/);
    assert.deepEqual(run.calls.map((c) => c.method), ["getMe"]);
  });
});

test("more than one user: each sender gets their own session, and with two ids their own memory project", async () => {
  await inTempDir(async (dir) => {
    const group = { id: -1001, type: "supergroup" };
    const run = await runBot(dir, ["--platform", "telegram", "--allow", "42,43", "--backend", "echo"], [
      { from: 42, chat: group, text: "hi from 42" },
      { from: 43, chat: group, text: "hi from 43" },
      { from: 42, text: "hi in private" }
    ]);
    assert.equal(run.code, 0, run.output);
    assert.match(run.output, /✓ live on telegram as echo · allowlist: 42, 43\n/);
    assert.deepEqual(run.calls.filter((c) => c.method === "sendMessage").map((c) => [c.body?.chat_id, c.body?.text]), [
      ["-1001", "Echo: hi from 42"],
      ["-1001", "Echo: hi from 43"],
      ["42", "Echo: hi in private"]
    ]);
    // With two ids, each user's sessions live in that user's own store under the Omega home (HOME/.omega/gateway/<workspace>/),
    // outside the working directory the agent's tools can reach.
    const gatewayRoot = join(dir, "home", ".omega", "gateway");
    const [workspaceDir] = await readdir(gatewayRoot);
    const userRoot = join(gatewayRoot, workspaceDir!);
    assert.deepEqual(await readdir(join(dir, "work", ".omega", "gateway")).catch(() => "absent"), "absent");
    const users = (await readdir(userRoot)).sort();
    assert.deepEqual(users.map((name) => name.replace(/-[0-9a-f]{8}$/, "-<digest>")), ["telegram-user-42-<digest>", "telegram-user-43-<digest>"]);
    const sessionsOf = async (user: string) => {
      const index = JSON.parse(await readFile(join(userRoot, user, "chat-sessions.v2", "index.json"), "utf8")) as {
        entries: { chatSessionId: string; projectId: string }[];
      };
      return index.entries.map((e) => [e.chatSessionId.replace(/-[0-9a-f]{12}$/, "-<digest>"), e.projectId.replace(/^.*(-telegram-user-)/, "<project>$1")]).sort();
    };
    assert.deepEqual(await sessionsOf(users[0]!), [
      ["gateway-telegram--1001-u-42-<digest>", "<project>-telegram-user-42"],
      ["gateway-telegram-42", "<project>-telegram-user-42"]
    ]);
    assert.deepEqual(await sessionsOf(users[1]!), [
      ["gateway-telegram--1001-u-43-<digest>", "<project>-telegram-user-43"]
    ]);
  });
});

test("--allow-all, and --session with two allowed ids, are refused before calling Telegram", async () => {
  await inTempDir(async (dir) => {
    const everyone = await runBot(dir, ["--platform", "telegram", "--allow-all", "--backend", "echo"], []);
    assert.equal(everyone.code, 1);
    assert.match(everyone.output, /✗ --allow-all is refused: every admitted message runs the chat agent's tools in this working directory, so name each user with --allow <telegram-user-id>\./);
    assert.deepEqual(everyone.calls, []);

    const session = await runBot(dir, ["--platform", "telegram", "--allow", "42", "--allow", "43", "--session", "mine", "--backend", "echo"], []);
    assert.equal(session.code, 1);
    assert.match(session.output, /✗ --session names one saved chat session, but 2 user ids are allowed \(42, 43\); each sender gets their own session\. Drop --session or allow exactly one id\./);
    assert.deepEqual(session.calls, []);
  });
});
