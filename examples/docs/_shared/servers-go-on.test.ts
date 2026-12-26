/**
 * A request that fails ends itself and not the server. An async listener that rejects would otherwise end the whole
 * process, and one caller that hangs up while it sends its body is enough for that.
 */

import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createGatewayRunner, createGatewayWebhookRegistry } from "@omega/gateway";
import { chatServer } from "../components/streaming/to-browser.ts";
import { createWebhookServer } from "../integrations/channels/signed-webhook.ts";

const examples = fileURLToPath(new URL("../..", import.meta.url));
/** Stand-ins for tests, and two servers with everything that can fail inside a `try`. */
const WITHOUT = new Set([
  "cookbook/69-a2a-client/peer.mjs",
  "docs/components/omega-agents/http-server.ts",
  "docs/how-to/memory/hme1/site-server.ts",
  "docs/how-to/memory/hme2/memory-bridge.ts",
  "docs/integrations/channels/serve-slack-loopback.ts",
  "docs/integrations/channels/vendor-stand-in.ts",
  "docs/integrations/ix2/a2a/peer.ts",
  "docs/memory/ingestion/site-server.ts",
  "docs/tutorials/ship-to-production/fakes.ts",
]);

/** Sends `text` as it is, and gives what comes back. With `hangUp` the caller leaves at once. */
async function raw(server: Server, text: string, hangUp = false): Promise<string> {
  const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
  let answer = "";
  socket.setEncoding("utf8").on("data", (part: string) => (answer += part));
  await new Promise<void>((resolve) => socket.write(text, () => resolve()));
  if (hangUp) setTimeout(() => socket.destroy(), 50);
  await new Promise<void>((resolve) => socket.on("close", () => resolve()));
  return answer;
}
const started = (server: Server) =>
  new Promise<Server>((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));

test("every example server with an async listener goes on when a request fails", () => {
  const files = ["cookbook/*/*.mjs", "deploy-matrix/*/server.mjs", "docs/**/*.ts"]
    .flatMap((pattern) => globSync(pattern, { cwd: examples }))
    .map((file) => file.replaceAll(path.sep, "/"))
    .filter((file) => !file.includes("node_modules/") && !/\.test\.\w+$/.test(file))
    .filter((file) =>
      /createServer\(\s*async\b/.test(readFileSync(path.join(examples, file), "utf8")),
    );
  assert.ok(files.length > 25, `${files.length} servers found`);
  const ends = files.filter((file) => {
    const source = readFileSync(path.join(examples, file), "utf8");
    return !WITHOUT.has(file) && !source.includes("\nEventEmitter.captureRejections = true;\n");
  });
  assert.deepEqual(ends, []);
});

test("a caller that hangs up while it sends its body ends only its own request", async () => {
  const runner = createGatewayRunner({ brain: { runTurn: async () => "" }, authorize: () => true });
  const server = await started(createWebhookServer(createGatewayWebhookRegistry({ runner })));
  const head =
    "POST /gateway/echo/webhook HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\nconnection: close\r\n\r\n";
  await raw(server, `${head}{"chatId"`, true);
  const response = await raw(server, `${head}${" ".repeat(100)}`);
  assert.match(response, /^HTTP\/1\.1 404 /); // no platform is registered: the registry has answered
  server.close();
});

test("an address that cannot be read gets an answer", async () => {
  const server = await started(chatServer());
  assert.match(
    await raw(server, "GET // HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n"),
    /^HTTP\/1\.1 500 /,
  );
  assert.match(
    await raw(
      server,
      "GET / HTTP/1.1\r\nhost: x\r\nsec-fetch-site: cross-site\r\nconnection: close\r\n\r\n",
    ),
    /^HTTP\/1\.1 403 /,
  );
  server.close();
});
