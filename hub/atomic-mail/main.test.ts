import assert from "node:assert/strict";
import { test } from "node:test";
import { preview } from "./main.ts";

test("Omega skips the mail server when the inbox key is missing or blank", () => {
  for (const env of [{}, { ATOMIC_MAIL_API_KEY: " " }]) {
    const { servers, skipped } = preview(env);
    assert.equal(servers.length, 0);
    assert.match(skipped[0]!.note, /ATOMIC_MAIL_API_KEY/);
  }
});

test("only the three inbox lookup tools are enabled on the hosted endpoint", () => {
  const { servers, skipped } = preview({ ATOMIC_MAIL_API_KEY: "offline" });
  assert.equal(skipped.length, 0);
  assert.equal(servers.length, 1);
  const server = servers[0]!;
  assert.equal(server.url, "https://mcp.atomicmail.ai/mcp");
  assert.deepEqual(server.headers, { "X-API-Key": "offline" });
  assert.deepEqual(server.enabledTools, ["search_messages", "read_inbox", "read_message"]);
  assert.equal(server.trusted, false);
});
