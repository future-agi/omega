import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { lastUserText, withStandInModel } from "./stand-in-model.ts";
import { openWebSocket, startLoopbackWebSocketServer, type ServerSocket } from "./ws-server.ts";

test("the loopback server speaks WebSocket: binary and text both ways, then close", async () => {
  const received: unknown[] = [];
  let server: ServerSocket | undefined;
  const ws = await startLoopbackWebSocketServer((socket) => {
    server = socket;
    socket.on("message", (data) => {
      received.push(data);
      socket.send(data instanceof Uint8Array ? data : `echo ${String(data)}`);
    });
  });
  try {
    const client = await openWebSocket(ws.url);
    const echoes: unknown[] = [];
    const done = new Promise<void>((resolve) => {
      client.addEventListener("message", (event) => {
        echoes.push(event.data);
        if (echoes.length === 3) resolve();
      });
    });
    client.send(new Uint8Array([1, 2, 3]));
    client.send("hi");
    client.send(new Uint8Array(70_000).fill(7));
    await done;
    assert.ok(server !== undefined);
    assert.deepEqual(received[0], new Uint8Array([1, 2, 3]));
    assert.equal(received[1], "hi");
    assert.equal((received[2] as Uint8Array).length, 70_000, "a 64-bit length frame arrives whole");
    assert.deepEqual(new Uint8Array(echoes[0] as ArrayBuffer), new Uint8Array([1, 2, 3]));
    assert.equal(echoes[1], "echo hi");
    assert.equal((echoes[2] as ArrayBuffer).byteLength, 70_000);
    const closed = new Promise<void>((resolve) => client.addEventListener("close", () => resolve(), { once: true }));
    client.close();
    await closed;
  } finally {
    await ws.close();
  }
});

test("the stand-in model answers by content, holds a request until it is aborted, and restores fetch", async () => {
  const before = globalThis.fetch;
  const controller = new AbortController();
  const { result, requests } = await withStandInModel(
    "openai:gpt-4o-mini",
    (view) => (lastUserText(view).includes("wait") ? "hold" : { text: `answer to ${lastUserText(view)}` }),
    async () => {
      const agent = { name: "A", instructions: "Answer.", model: "openai:gpt-4o-mini" };
      const first = await runAgent(agent, "ping");
      const held = runAgent(agent, "wait for me", { run: { signal: controller.signal } }).then(
        () => "answered",
        () => "aborted"
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort(new Error("stop"));
      return { first: String(first.content), held: await held };
    }
  );
  assert.deepEqual(result, { first: "answer to ping", held: "aborted" });
  assert.equal(requests.length, 2);
  assert.equal(globalThis.fetch, before);
});
