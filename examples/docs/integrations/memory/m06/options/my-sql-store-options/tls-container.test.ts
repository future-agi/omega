// `rejectUnauthorized: false` accepts a certificate no trusted authority signed: against a stand-in
// that serves a self-signed one, the store connects over TLS, with no server name for an IP host.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startMySqlStandIn } from "../../mysql-stand-in.ts";
import { selfSignedCertificate } from "../../tls-certificate.ts";
import { main } from "./tls-container.ts";

test("the self-signed certificate is accepted and the store works inside TLS", async (t) => {
  const certificate = selfSignedCertificate("mysql.internal");
  const server = await startMySqlStandIn({ tls: true, certificate });
  t.after(() => server.close());
  assert.deepEqual(await main(server.port), ["Staging data is reset every night."]);
  assert.deepEqual(server.secured, [""], "one TLS session, and no server name for 127.0.0.1");
  assert.deepEqual(server.handshakes, [{ user: "root", database: "omega" }]);
});
