// "Embed an agent in a Node server" on the real vendor: the page's server, on a local port, answers a
// POST /chat from OpenAI. It needs an OpenAI key and bills that account (one short reply).
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... node --import tsx --test examples/docs/deploy/embed-in-a-node-server/http-server.live.test.ts
//
// Without both variables the test is skipped. The keyless test beside it replays a recorded OpenAI reply.
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { networkGuardInstalled } from "@omega/core/testing";
// @ts-expect-error: plain JavaScript on purpose, with no declaration file.
import { resolveSync } from "../../_shared/workspace-resolve.mjs";

const skip =
  process.env.OMEGA_DOCS_LIVE !== "1"
    ? "set OMEGA_DOCS_LIVE=1 to call OpenAI"
    : !process.env.OPENAI_API_KEY
      ? "KEY-PENDING: set OPENAI_API_KEY"
      : networkGuardInstalled()
        ? "the snippet runner blocks the network; run this file with node --import tsx --test"
        : undefined;

test("the page's server answers POST /chat with a reply from OpenAI", { skip }, async () => {
  // @omega/sdk resolves to its built dist/, as it does in the snippet runner.
  if (typeof nodeModule.registerHooks === "function") nodeModule.registerHooks({ resolve: resolveSync });
  const { createAgentServer } = await import("./http-server.ts");
  const server = createAgentServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`;
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "Can I return a gift?" }) });
    const json = (await response.json()) as { reply: string; usage: { inputTokens?: number; outputTokens?: number } };
    process.stdout.write(`POST /chat -> ${response.status}\nreply: ${json.reply}\nusage: ${JSON.stringify(json.usage)}\n`);
    assert.equal(response.status, 200);
    assert.ok(json.reply.length > 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
