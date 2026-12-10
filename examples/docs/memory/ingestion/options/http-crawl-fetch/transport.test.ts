import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "./server.ts";
import { main } from "./transport.ts";

test("the user agent and headers are sent, the body is cut at maxBytes, a slow page times out", async () => {
  const server = await startServer();
  try {
    assert.deepEqual(await main(server.url), {
      echoed: "acme-indexer/1.0 Bearer <token>",
      longLength: 40,
      slow: "AbortError"
    });
  } finally {
    await server.close();
  }
});
