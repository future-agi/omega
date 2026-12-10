// Test plumbing, not shown on any page: a self-signed TLS certificate made at test time, so no key
// is ever committed. It encodes a minimal X.509 v3 certificate by hand (DER), for a fresh P-256
// key, with the given DNS name as its common name and its subjectAltName, and signs it with
// ECDSA-SHA256. The MySQL stand-in serves it; a test passes it as `ca` to trust it.
import { generateKeyPairSync, sign } from "node:crypto";

function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const der = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), length(content.length), content]);
const sequence = (...parts: Buffer[]) => der(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]) => der(0x31, Buffer.concat(parts));
const explicit = (n: number, content: Buffer) => der(0xa0 + n, content);
const octets = (content: Buffer) => der(0x04, content);
const bits = (content: Buffer) => der(0x03, Buffer.concat([Buffer.from([0]), content]));
const TRUE = der(0x01, Buffer.from([0xff]));

function integer(value: Buffer): Buffer {
  return der(0x02, (value[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0]), value]) : value);
}

function oid(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const body = [40 * first + second];
  for (const arc of rest) {
    const groups = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) groups.unshift((value & 0x7f) | 0x80);
    body.push(...groups);
  }
  return der(0x06, Buffer.from(body));
}

function utcTime(date: Date): Buffer {
  const text = date.toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z";
  return der(0x17, Buffer.from(text));
}

export interface TestCertificate {
  /** The certificate, PEM: the server presents it, and a client that trusts it passes it as `ca`. */
  readonly cert: string;
  /** Its private key, PEM, generated in memory for this test run. */
  readonly key: string;
}

export function selfSignedCertificate(dnsName: string): TestCertificate {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const name = sequence(set(sequence(oid("2.5.4.3"), der(0x0c, Buffer.from(dnsName)))));
  const ecdsaWithSha256 = sequence(oid("1.2.840.10045.4.3.2"));
  const now = Date.now();
  const extensions = sequence(
    sequence(oid("2.5.29.19"), TRUE, octets(sequence(TRUE))),
    sequence(oid("2.5.29.17"), octets(sequence(der(0x82, Buffer.from(dnsName)))))
  );
  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))),
    integer(Buffer.from([0x01, 0x23, 0x45, 0x67])),
    ecdsaWithSha256,
    name,
    sequence(utcTime(new Date(now - 60_000)), utcTime(new Date(now + 86_400_000))),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    explicit(3, extensions)
  );
  const certificate = sequence(tbs, ecdsaWithSha256, bits(sign("sha256", tbs, privateKey)));
  const base64 = certificate.toString("base64").replace(/.{64}/g, "$&\n").replace(/\n$/, "");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
    key: String(privateKey.export({ type: "pkcs8", format: "pem" }))
  };
}
