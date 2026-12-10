import assert from "node:assert/strict";
import { test } from "node:test";
import { createGatewayRunner, ERROR_REPLY } from "@omega/gateway";
import { main } from "./brain.ts";

test("runTurn gets the session key, source, text and the bare message id as dedupeKey", async () => {
  const { seen, ok } = await main();
  assert.deepEqual(seen[0], {
    sessionKey: "telegram:dm:5501",
    source: { platform: "telegram", chatId: "5501", userId: "42", chatType: "dm" },
    text: "hello",
    dedupeKey: "7"
  });
  assert.deepEqual(ok, { status: "ok", sessionKey: "telegram:dm:5501", reply: "You said: hello" });
});

test("a brain that throws becomes ERROR_REPLY for the sender and an error event for you", async () => {
  const { failed, errors } = await main();
  assert.deepEqual(failed, { status: "ok", sessionKey: "telegram:dm:5501", reply: ERROR_REPLY });
  assert.deepEqual(errors, ["model timed out"]);
});

test("turns for one session run one after another; other sessions run alongside", async () => {
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runner = createGatewayRunner({
    authorize: () => true,
    brain: {
      async runTurn({ sessionKey, text }) {
        log.push(`start ${sessionKey} ${text}`);
        if (text === "slow") await gate;
        log.push(`end ${sessionKey} ${text}`);
        return text;
      }
    }
  });
  const a = { platform: "echo", chatId: "a", userId: "a", chatType: "dm" } as const;
  const b = { platform: "echo", chatId: "b", userId: "b", chatType: "dm" } as const;
  const first = runner.handle({ source: a, text: "slow" });
  const second = runner.handle({ source: a, text: "next" });
  const other = runner.handle({ source: b, text: "other" });
  await other;
  assert.deepEqual(log, ["start echo:dm:a slow", "start echo:dm:b other", "end echo:dm:b other"]);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(log.slice(3), ["end echo:dm:a slow", "start echo:dm:a next", "end echo:dm:a next"]);
});
