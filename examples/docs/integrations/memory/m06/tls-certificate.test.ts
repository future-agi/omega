// The test certificate is a valid self-signed X.509 certificate for the name it was made for, and a
// TLS client accepts it only when it trusts it as `ca` and asks for that name.
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { connect, createServer } from "node:tls";
import { test } from "node:test";
import { selfSignedCertificate } from "./tls-certificate.ts";

test("the certificate names the host, and signs itself", () => {
  const { cert } = selfSignedCertificate("mysql.internal");
  const parsed = new X509Certificate(cert);
  assert.equal(parsed.subject, "CN=mysql.internal");
  assert.equal(parsed.subjectAltName, "DNS:mysql.internal");
  assert.equal(parsed.checkHost("mysql.internal"), "mysql.internal");
  assert.equal(parsed.verify(parsed.publicKey), true);
});

test("a TLS client accepts it only with it as ca and the right name", async (t) => {
  const certificate = selfSignedCertificate("mysql.internal");
  const server = createServer(certificate, (socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const handshake = (options: { ca?: string; servername: string }) =>
    new Promise<string>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port, ...options });
      socket.once("secureConnect", () => (socket.destroy(), resolve("trusted")));
      socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
    });
  assert.equal(await handshake({ ca: certificate.cert, servername: "mysql.internal" }), "trusted");
  assert.equal(await handshake({ servername: "mysql.internal" }), "DEPTH_ZERO_SELF_SIGNED_CERT");
  assert.equal(await handshake({ ca: certificate.cert, servername: "db.internal" }), "ERR_TLS_CERT_ALTNAME_INVALID");
});
