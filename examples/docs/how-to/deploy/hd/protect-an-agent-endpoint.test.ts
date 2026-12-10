// Tests for "Protect an agent endpoint": refusals before any model call, the identity each run gets,
// and memory that stays with the caller whatever the request body claims.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/core";
import { withReplay } from "../../../_shared/replay-fetch.ts";
import { AGENT_CALLERS, TOKENS, main as check, send } from "./protect-an-agent-endpoint-check.ts";
import {
  callerFor,
  createProtectedServer,
  loadCallers,
  main,
  sha256
} from "./protect-an-agent-endpoint.ts";

test("step 1: a caller is found by the hash of a bearer token, and only that way", () => {
  const callers = loadCallers(AGENT_CALLERS);
  assert.ok(!AGENT_CALLERS.includes(TOKENS.ada), "the configuration holds hashes, not tokens");
  assert.deepEqual(callerFor(`Bearer ${TOKENS.ada}`, callers), { userId: "ada", orgId: "acme" });
  assert.deepEqual(callerFor(`bearer ${TOKENS.bob}`, callers), { userId: "bob", orgId: "acme" });
  for (const header of [undefined, "", TOKENS.ada, `Basic ${TOKENS.ada}`, "Bearer guessed", `Bearer ${sha256(TOKENS.ada)}`]) {
    assert.equal(callerFor(header, callers), undefined, String(header));
  }
  assert.equal(loadCallers(undefined).size, 0);
});

test("check: refusals come first; Ada's memory reaches Ada's runs and not Bob's", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { responses, requests, lines } = await check();
  assert.deepEqual(responses.map((r) => r.status), [401, 401, 200, 200, 200]);
  assert.equal(responses[0]!.auth, "Bearer");
  assert.equal(requests.length, 3, "the two refused requests made no model call");
  assert.ok(!requests[0]!.view.system.includes("4417"));
  assert.ok(requests[1]!.view.system.includes("My locker code is 4417."), "Ada's second run recalls her fact");
  assert.ok(!requests[2]!.view.system.includes("4417"), "Bob's run, claiming to be Ada, recalls nothing of hers");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("each run is labelled with the caller's ids, never the body's", async () => {
  const memory = new InMemoryMemoryStore();
  const { requests } = await withReplay(
    (await import("./protect-an-agent-endpoint-check.ts")).fixture,
    async () => {
      const server = createProtectedServer(loadCallers(AGENT_CALLERS), memory);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`;
      try {
        await send(url, TOKENS.ada, { message: "My locker code is 4417.", conversation: "gym" });
        await send(url, TOKENS.ada, { message: "What is my locker code?", conversation: "gym" });
        await send(url, TOKENS.bob, { message: "What is my locker code?", conversation: "gym", userId: "ada" });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );
  assert.equal(requests.length, 3);
  const stored = await memory.list();
  assert.ok(stored.length >= 4);
  const owners = new Set(stored.map((record) => `${record.ownerId} ${record.sessionId}`));
  assert.deepEqual([...owners].sort(), ["ada ada/gym", "bob bob/gym"]);
});

test("a body that is not a message gets 400, another path 404, and neither calls the model", async () => {
  const server = createProtectedServer(loadCallers(AGENT_CALLERS), new InMemoryMemoryStore());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const { result } = await withReplay({ exchanges: [] }, async () => [
      (await send(`${base}/chat`, TOKENS.ada, { text: "hi" })).status,
      (await send(`${base}/other`, TOKENS.ada, { message: "hi" })).status
    ]);
    assert.deepEqual(result, [400, 404]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a failed model call answers 502 with a fixed message and logs the cause", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const server = createProtectedServer(loadCallers(AGENT_CALLERS), new InMemoryMemoryStore());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`;
  try {
    const { result } = await withReplay("openai/unauthorized", () => send(url, TOKENS.ada, { message: "hi" }));
    assert.equal(result.status, 502);
    assert.equal(result.text, '{"error":"The agent could not answer."}');
    assert.equal(logged.mock.callCount(), 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("main() reads AGENT_CALLERS and listens on 127.0.0.1", async (t) => {
  t.mock.method(console, "log", () => {});
  const previous = process.env.AGENT_CALLERS;
  process.env.AGENT_CALLERS = AGENT_CALLERS;
  const server = await main(0);
  try {
    const address = server.address() as AddressInfo;
    assert.equal(address.address, "127.0.0.1");
    const url = `http://127.0.0.1:${address.port}/chat`;
    const { result } = await withReplay({ exchanges: [] }, () => send(url, "guessed", { message: "hi" }));
    assert.equal(result.status, 401);
  } finally {
    if (previous === undefined) delete process.env.AGENT_CALLERS;
    else process.env.AGENT_CALLERS = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
