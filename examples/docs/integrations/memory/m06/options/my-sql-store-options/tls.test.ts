// With tls set, a server that does not offer TLS is refused before any credential is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startMySqlStandIn } from "../../mysql-stand-in.ts";
import { main } from "./tls.ts";

test("tls: true refuses a server that does not advertise CLIENT_SSL", async (t) => {
  const server = await startMySqlStandIn();
  t.after(() => server.close());
  assert.equal(await main("127.0.0.1", server.port), "mysql: TLS was requested but the server does not advertise CLIENT_SSL");
  assert.deepEqual(server.handshakes, [], "no handshake response, so no credential, was sent");
});
