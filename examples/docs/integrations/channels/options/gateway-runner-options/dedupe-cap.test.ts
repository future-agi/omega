import assert from "node:assert/strict";
import { test } from "node:test";
import { createGatewayRunner } from "@omega/gateway";
import { main } from "./dedupe-cap.ts";

test("an id repeats as duplicate per chat until dedupeCap newer ids push it out", async () => {
  const { statuses, turns } = await main();
  assert.deepEqual(statuses, ["ok", "duplicate", "ok", "ok", "ok"]);
  assert.equal(turns, 4);
});

test("a message with no messageId is never treated as a duplicate", async () => {
  const runner = createGatewayRunner({ brain: { runTurn: async () => "ok" }, authorize: () => true });
  const source = { platform: "echo", chatId: "c", userId: "u", chatType: "dm" } as const;
  assert.equal((await runner.handle({ source, text: "a" })).status, "ok");
  assert.equal((await runner.handle({ source, text: "a" })).status, "ok");
});

test("dedupe runs before access: a denied message is remembered too", async () => {
  let allowed = false;
  const runner = createGatewayRunner({ brain: { runTurn: async () => "ok" }, authorize: () => allowed });
  const source = { platform: "echo", chatId: "c", userId: "u", chatType: "dm" } as const;
  assert.equal((await runner.handle({ source, text: "a", messageId: "9" })).status, "denied");
  allowed = true;
  assert.equal((await runner.handle({ source, text: "a", messageId: "9" })).status, "duplicate");
});
