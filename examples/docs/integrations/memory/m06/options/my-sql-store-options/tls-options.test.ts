// The object form of `tls`, against a stand-in that serves a self-signed certificate for
// mysql.internal, made for the test run. `ca` trusts it and `servername` names it, so the TLS
// handshake completes and the credentials travel inside it. Without `ca` the certificate is
// refused, a `servername` it does not carry is refused, and in both cases no credential is sent.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MySqlMemoryStore } from "@omega/memory";
import { startMySqlStandIn } from "../../mysql-stand-in.ts";
import { selfSignedCertificate } from "../../tls-certificate.ts";
import { main } from "./tls-options.ts";

const CLIENT_SSL = 0x0800;

async function tlsServer(t: TestContext) {
  const certificate = selfSignedCertificate("mysql.internal");
  const server = await startMySqlStandIn({ tls: true, certificate, user: "omega" });
  t.after(() => server.close());
  return { server, ca: certificate.cert };
}

test("ca and servername: the handshake completes and the credentials arrive inside TLS", async (t) => {
  const { server, ca } = await tlsServer(t);
  const dir = mkdtempSync(join(tmpdir(), "omega-m06-mysql-ca-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const caFile = join(dir, "company-ca.pem");
  writeFileSync(caFile, ca);

  assert.equal(await main("127.0.0.1", server.port, caFile), "connected");
  assert.equal(server.sslRequests.length, 1);
  assert.ok((server.sslRequests[0]! & CLIENT_SSL) !== 0, "the SSLRequest sets CLIENT_SSL");
  assert.deepEqual(server.secured, ["mysql.internal"], "the client asked for mysql.internal");
  assert.deepEqual(server.handshakes, [{ user: "omega", database: "omega" }]);
});

test("without ca, Node's default authorities refuse the certificate before any credential", async (t) => {
  const { server } = await tlsServer(t);
  const opening = MySqlMemoryStore.open({
    mysql: { host: "127.0.0.1", port: server.port, user: "omega", tls: { servername: "mysql.internal" } }
  });
  await assert.rejects(opening, /self[- ]signed certificate/);
  assert.deepEqual(server.handshakes, []);
});

test("a servername the certificate does not carry is refused", async (t) => {
  const { server, ca } = await tlsServer(t);
  const opening = MySqlMemoryStore.open({
    mysql: { host: "127.0.0.1", port: server.port, user: "omega", tls: { ca, servername: "db.internal" } }
  });
  await assert.rejects(opening, /does not match certificate's altnames/);
  assert.deepEqual(server.handshakes, []);
});

test("without a certificate to finish with, the bytes after the SSLRequest are a TLS record", async (t) => {
  const server = await startMySqlStandIn({ tls: true });
  t.after(() => server.close());
  const opening = MySqlMemoryStore.open({ mysql: { host: "127.0.0.1", port: server.port, tls: true } });
  await assert.rejects(opening);
  const hello = server.clientHellos[0]!;
  assert.equal(hello[0], 0x16, "a TLS handshake record, not a handshake response");
  assert.ok(!hello.includes(Buffer.from("127.0.0.1")), "an IP address is sent no server name");
  assert.deepEqual(server.handshakes, []);
});
