// The smallest example: what the run produced, and the four sources in the request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { ANSWER, SEATS } from "./replies.ts";
import { main } from "./seats.ts";

test("instructions, recalled memory, history and tools all reach the request", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: SEATS }, main);

  assert.equal(result.content, ANSWER);
  const system = requests[0]!.view.system;
  assert.ok(system.startsWith("Pick one free seat for the traveller.\n\nMemory context:\n"), system);
  assert.match(system, /\[user\] recorded-at=\S+ Ada wants a window seat, never a middle seat\.$/);
  assert.deepEqual(requests[0]!.view.messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.deepEqual(requests[0]!.view.tools, ["find_seats"]);
  // The memory context is built once per run: the second request's system prompt is the same.
  assert.equal(requests[1]!.view.system, system);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `answer: ${ANSWER}`,
    "recalled: Ada wants a window seat, never a middle seat."
  ]);
});
