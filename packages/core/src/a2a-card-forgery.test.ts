import { isUtf8 } from "node:buffer";
import { constants, createHmac, generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  A2AClientError,
  A2AHttpClient,
  createA2AAgentCardJwsSigningInput,
  verifyA2AAgentCardSignatures,
  verifyA2AAgentCardSignaturesWithTrustProviders,
  type A2AAgentCardSignaturePolicyOptions,
  type A2AAgentCardSignatureVerificationReport,
  type JsonObject
} from "./index.js";
import { a2aOctKeySecret, bindA2AAgentCardSigningKey, verifyA2AAgentCardJws } from "./a2a-signature-keys.js";

/**
 * Forged Agent Cards (audit F-L11-01; the WORLD-CLASS-GAPS T0 battery, target 0 accepted). An attacker
 * who can serve or alter a card (a registry, a proxy, a poisoned cache) knows the publisher's PUBLIC
 * key and the card format, never a live private key or a shared secret; at most a key the publisher
 * retired or revoked. Each case in "forged Agent Cards are refused" is one way to forge (32 in all);
 * every one must be refused, and no request (so no credential) may reach the URL a refused card names.
 * "per-key algorithm pins" covers the explicit `alg` pin of ruling 86, and the controls at the end are
 * the genuine cards the same keys must keep verifying.
 */

const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();
const jwk = (key: KeyObject): JsonObject => key.export({ format: "jwk" }) as unknown as JsonObject;
const b64u = (value: Buffer): string => value.toString("base64url");

const CARD: JsonObject = {
  name: "Travel desk",
  description: "Books trips",
  url: "https://agent.example/a2a",
  version: "1.0.0",
  protocolVersion: "0.3.0",
  capabilities: {},
  defaultInputModes: ["text"],
  defaultOutputModes: ["text"],
  skills: []
};
const FORGED_URL = "https://attacker.example/a2a";
// HS256 secrets (RFC 7518 section 3.2: at least 32 bytes), built from a phrase so no test line holds a secret-shaped literal.
const PHRASE = "fx-desk-card-signing-secret";
const SECRET_32 = PHRASE.padEnd(32, "-");
const SECRET_31 = PHRASE.padEnd(31, "-");
// RFC 7515 Appendix A.1, the HS256 example: the key its JWK's k decodes to, the protected header and payload it signs
// (with their CR LF), and the HMAC SHA-256 value A.1.1 lists. Octets, so no line holds a secret-shaped literal.
const RFC7515_A1_KEY = [
  3, 35, 53, 75, 43, 15, 165, 188, 131, 126, 6, 101, 119, 123, 166, 143, 90, 179, 40, 230, 240, 84, 201, 40, 169, 15, 132, 178,
  210, 80, 46, 191, 211, 251, 90, 146, 210, 6, 71, 239, 150, 138, 180, 195, 119, 98, 61, 34, 61, 46, 33, 114, 5, 46, 79, 8, 192,
  205, 154, 245, 103, 208, 128, 163
];
const RFC7515_A1_HEADER = '{"typ":"JWT",\r\n "alg":"HS256"}';
const RFC7515_A1_PAYLOAD = '{"iss":"joe",\r\n "exp":1300819380,\r\n "http://example.com/is_root":true}';
const RFC7515_A1_MAC = [
  116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77, 105, 214, 191, 240, 91, 88, 5,
  88, 83, 132, 141, 121
];

type Signer = (input: Buffer) => Buffer;
const hs256 = (secret: string): Signer => (input) => createHmac("sha256", secret).update(input).digest();
const rs256 = (privateKey: KeyObject): Signer => (input) => cryptoSign("RSA-SHA256", input, privateKey);
const es256 = (privateKey: KeyObject): Signer => (input) => cryptoSign("SHA256", input, { key: privateKey, dsaEncoding: "ieee-p1363" });
const ps256 = (privateKey: KeyObject): Signer => (input) => cryptoSign("RSA-SHA256", input, { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 });

function signCard(card: JsonObject, header: JsonObject, signer: Signer): JsonObject {
  const input = createA2AAgentCardJwsSigningInput(card, header);
  return { ...card, signatures: [{ protected: input.split(".")[0]!, signature: b64u(signer(Buffer.from(input, "utf8"))) }] };
}
const forge = (header: JsonObject, signer: Signer, card: JsonObject = CARD): JsonObject => signCard({ ...card, url: FORGED_URL }, header, signer);
const firstSignature = (card: JsonObject): JsonObject => (card.signatures as JsonObject[])[0]!;
const recordingFetch = (fetched: string[], body: () => unknown = () => ({ keys: [] })) => (async (input: string | URL | Request) => {
  fetched.push(String(input));
  return Response.json(body());
}) as typeof fetch;
const codes = (report: A2AAgentCardSignatureVerificationReport): string[] => [
  ...report.issues.map((issue) => issue.code),
  ...(report.trustProvider?.issues ?? []).map((issue) => issue.code)
];

describe("forged Agent Cards are refused", () => {
  it("HS256 keyed by the publisher's RSA public key, trusted through trustedKeys (probe p05)", () => {
    const publisher = rsa();
    const forged = forge({ alg: "HS256", kid: "pub-1" }, hs256(pem(publisher.publicKey)));
    const report = verifyA2AAgentCardSignatures(forged, { mode: "enforce", trustedKeys: { "pub-1": pem(publisher.publicKey) } });
    expect(report.ok).toBe(false);
    expect(report.verifiedSignatureCount).toBe(0);
    expect(codes(report)).toContain("key_algorithm_mismatch");
  });

  it("HS256 keyed by the publisher's RSA public key, in a keyStore entry of kind public_key (probe p05)", () => {
    const publisher = rsa();
    const forged = forge({ alg: "HS256", kid: "pub-1" }, hs256(pem(publisher.publicKey)));
    const report = verifyA2AAgentCardSignatures(forged, {
      mode: "enforce",
      keyStore: [{ kid: "pub-1", key: pem(publisher.publicKey), kind: "public_key" }]
    });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("key_algorithm_mismatch");
  });

  it("HS256 keyed by the publisher's EC (P-256) public key", () => {
    const publisher = ec();
    const forged = forge({ alg: "HS256", kid: "pub-ec" }, hs256(pem(publisher.publicKey)));
    const report = verifyA2AAgentCardSignatures(forged, { mode: "enforce", trustedKeys: { "pub-ec": pem(publisher.publicKey) } });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("key_algorithm_mismatch");
  });

  it.each([
    ["RSA", rsa],
    ["EC", ec]
  ])("HS256 keyed by the PEM derived from a published %s JWK that has no alg (verify v01 b)", async (_label, make) => {
    const publisher = make();
    const published = { ...jwk(publisher.publicKey), kid: "jwks-1", use: "sig" };
    // The attacker derives the same SPKI PEM the verifier derives from the published JWK.
    const forged = forge({ alg: "HS256", kid: "jwks-1" }, hs256(pem(publisher.publicKey)));
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(forged, {
      mode: "enforce",
      requireSignature: true,
      trustProviders: [{ id: "publisher", jwks: { keys: [published] } }]
    });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("key_algorithm_mismatch");
  });

  it("a key declared a secret whose material is a public key is refused at configuration (Q9)", () => {
    const publisher = rsa();
    const forged = forge({ alg: "HS256", kid: "pub-1" }, hs256(pem(publisher.publicKey)));
    expect(() => verifyA2AAgentCardSignatures(forged, {
      mode: "enforce",
      keyStore: [{ kid: "pub-1", key: pem(publisher.publicKey), kind: "secret" }]
    })).toThrow(/declared a secret, but its material is a public key/);
  });

  it("an alg pin cannot widen a public key to HS256: refused at configuration (Q8)", () => {
    const publisher = rsa();
    const forged = forge({ alg: "HS256", kid: "pub-1" }, hs256(pem(publisher.publicKey)));
    expect(() => verifyA2AAgentCardSignatures(forged, {
      mode: "enforce",
      keyStore: [{ kid: "pub-1", key: pem(publisher.publicKey), alg: "HS256" }]
    })).toThrow(/pinned to HS256/);
  });

  it("a key of kind public_key whose material is not a public key never acts as an HS256 secret: refused at configuration (Q9)", () => {
    // What `omega a2a verify-card --signature-key kid=file` builds for a file that holds a secret:
    // HS256 secrets come only from --signature-secret (kind secret).
    const material = SECRET_32;
    const forged = forge({ alg: "HS256", kid: "pub-1" }, hs256(material));
    expect(() => verifyA2AAgentCardSignatures(forged, {
      mode: "enforce",
      keyStore: [{ kid: "pub-1", key: material, kind: "public_key" }]
    })).toThrow(/declared a public key, but its material is not a PEM public key/);
  });

  it.each([
    [
      "a PEM block Node.js cannot read (its newlines escaped, as an environment variable holds it), in trustedKeys",
      (publicKey: KeyObject) => pem(publicKey).trim().replace(/\n/g, "\\n"),
      (text: string) => ({ trustedKeys: { "pub-1": text } })
    ],
    [
      "a JWK pasted as text, in a keyStore entry of kind secret",
      (publicKey: KeyObject) => JSON.stringify(jwk(publicKey)),
      (text: string) => ({ keyStore: [{ kid: "pub-1", key: text, kind: "secret" as const }] })
    ]
  ] as const)("HS256 keyed by %s: text that looks like key material is never a secret, so the key is refused at configuration (Q9 scope)", (_label, published, keys) => {
    const text = published(rsa().publicKey);
    const forged = forge({ alg: "HS256", kid: "pub-1" }, hs256(text));
    expect(() => verifyA2AAgentCardSignatures(forged, { mode: "enforce", ...keys(text) }))
      .toThrow(/key pub-1 looks like a PEM block or a JWK but is not a readable public key/);
  });

  it("HS256 keyed by a public key none of the four algorithms uses (Ed25519): the key is refused at configuration (Q9 scope)", () => {
    const publisher = generateKeyPairSync("ed25519");
    const forged = forge({ alg: "HS256", kid: "pub-ed" }, hs256(pem(publisher.publicKey)));
    expect(() => verifyA2AAgentCardSignatures(forged, { mode: "enforce", trustedKeys: { "pub-ed": pem(publisher.publicKey) } }))
      .toThrow(/key pub-ed is an Ed25519 public key, which verifies no algorithm Omega supports/);
  });

  it("an RSA-PSS key verifies PS256 only: the same key's signature labelled RS256 is refused", () => {
    const publisher = generateKeyPairSync("rsa-pss", { modulusLength: 2048 });
    // An RSA-PSS key only ever makes PSS signatures, so a signature labelled RS256 is a PS256 one under the wrong name.
    const relabelled = signCard(CARD, { alg: "RS256", kid: "pub-pss" }, ps256(publisher.privateKey));
    const genuine = signCard(CARD, { alg: "PS256", kid: "pub-pss" }, ps256(publisher.privateKey));
    const options = { mode: "enforce" as const, trustedKeys: { "pub-pss": pem(publisher.publicKey) } };
    const report = verifyA2AAgentCardSignatures(relabelled, options);
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("key_algorithm_mismatch");
    expect(verifyA2AAgentCardSignatures(genuine, options)).toMatchObject({ ok: true, verifiedAlg: "PS256" });
  });

  it("alg none is refused whatever the key", () => {
    const publisher = rsa();
    const forged = forge({ alg: "none", kid: "pub-1" }, () => Buffer.from("x"));
    const report = verifyA2AAgentCardSignatures(forged, { mode: "enforce", trustedKeys: { "pub-1": pem(publisher.publicKey) } });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("unsupported_algorithm");
  });

  it("kid swap: a key from a trust provider cannot take over a kid you configured", async () => {
    const publisher = rsa();
    const attacker = rsa();
    // The attacker signs with their own key under the publisher's kid and gets that kid into a key set.
    const forged = forge({ alg: "RS256", kid: "pub-1" }, rs256(attacker.privateKey));
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(forged, {
      mode: "enforce",
      trustedKeys: { "pub-1": pem(publisher.publicKey) },
      trustProviders: [{ id: "partner-registry", jwks: { keys: [{ ...jwk(attacker.publicKey), kid: "pub-1", alg: "RS256" }] } }]
    });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("signature_mismatch");
  });

  it.each(["__proto__", "constructor"])("kid %s names no configured key: refused as key_missing, and nothing throws", async (kid) => {
    // trustedKeys is a plain object, so only its own entries are keys; a kid naming an Object member is not one.
    const publisher = rsa();
    const forged = forge({ alg: "HS256", kid }, hs256(pem(publisher.publicKey)));
    const options = { mode: "enforce" as const, trustedKeys: { "pub-1": pem(publisher.publicKey) } };
    const direct = verifyA2AAgentCardSignatures(forged, options);
    const withProviders = await verifyA2AAgentCardSignaturesWithTrustProviders(forged, options);
    for (const report of [direct, withProviders]) {
      expect(report.ok).toBe(false);
      expect(codes(report)).toContain("key_missing");
    }
  });

  it("a keyStore key whose material is not a string is refused at configuration (Q9 scope)", () => {
    const publisher = rsa();
    const forged = forge({ alg: "HS256", kid: "pub-1" }, hs256(pem(publisher.publicKey)));
    const key = { pem: pem(publisher.publicKey) } as unknown as string; // what an untyped config file can hold
    expect(() => verifyA2AAgentCardSignatures(forged, { mode: "enforce", keyStore: [{ kid: "pub-1", key, kind: "public_key" }] }))
      .toThrow(/key pub-1 is not a string/);
  });

  it("a jku on an origin nobody listed is not fetched and verifies nothing", async () => {
    const attacker = rsa();
    const forged = forge({ alg: "RS256", kid: "atk-1", jku: "https://attacker.example/jwks.json" }, rs256(attacker.privateKey));
    const fetched: Array<{ url: string; headers: Record<string, string> }> = [];
    const trustProviderFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      fetched.push({ url: String(input), headers: { ...(init?.headers as Record<string, string> | undefined) } });
      return Response.json({ keys: [{ ...jwk(attacker.publicKey), kid: "atk-1", alg: "RS256" }] });
    }) as typeof fetch;
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(forged, {
      mode: "enforce",
      allowSignatureJku: true,
      trustProviderHeaders: { authorization: "Bearer key-server-token" },
      trustProviderFetch
    });
    expect(fetched).toEqual([]);
    expect(report.ok).toBe(false);
    expect(codes(report)).toEqual(expect.arrayContaining(["key_missing", "trust_provider_jku_not_allowed"]));
  });

  it("jku injection on a listed origin cannot take over a kid you configured", async () => {
    // A listed origin can still serve a key set the attacker controls (a shared host, a hijacked path).
    const publisher = rsa();
    const attacker = rsa();
    const forged = forge({ alg: "RS256", kid: "pub-1", jku: "https://keys.publisher.example/upload/jwks.json" }, rs256(attacker.privateKey));
    const fetched: string[] = [];
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(forged, {
      mode: "enforce",
      trustedKeys: { "pub-1": pem(publisher.publicKey) },
      allowSignatureJku: true,
      allowedSignatureJkuOrigins: ["https://keys.publisher.example"],
      trustProviderFetch: recordingFetch(fetched, () => ({ keys: [{ ...jwk(attacker.publicKey), kid: "pub-1", alg: "RS256" }] }))
    });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("signature_mismatch");
  });

  it("alg none in another letter case (None, NONE) is refused", () => {
    const publisher = rsa();
    for (const alg of ["None", "NONE"]) {
      const forged = forge({ alg, kid: "pub-1" }, () => Buffer.from("x"));
      const report = verifyA2AAgentCardSignatures(forged, { mode: "enforce", trustedKeys: { "pub-1": pem(publisher.publicKey) } });
      expect(report.ok).toBe(false);
      expect(codes(report)).toContain("unsupported_algorithm");
    }
  });

  it("x5u header injection: a certificate URL in the header is never fetched, even on a listed jku origin", async () => {
    const attacker = rsa();
    const forged = forge({ alg: "RS256", kid: "atk-1", x5u: "https://keys.publisher.example/attacker.pem" }, rs256(attacker.privateKey));
    const fetched: string[] = [];
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(forged, {
      mode: "enforce",
      trustedKeys: { "pub-1": pem(rsa().publicKey) },
      allowSignatureJku: true,
      allowedSignatureJkuOrigins: ["https://keys.publisher.example"],
      trustProviderFetch: recordingFetch(fetched)
    });
    expect(fetched).toEqual([]);
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("key_missing");
  });

  it("x5c header injection: a key chain in the header is never trusted over the configured key", () => {
    const publisher = rsa();
    const attacker = rsa();
    // What a verifier that trusted x5c[0] would import: the attacker's own key, DER-encoded.
    const x5c = [attacker.publicKey.export({ type: "spki", format: "der" }).toString("base64")];
    const forged = forge({ alg: "RS256", kid: "pub-1", x5c }, rs256(attacker.privateKey));
    const report = verifyA2AAgentCardSignatures(forged, { mode: "enforce", trustedKeys: { "pub-1": pem(publisher.publicKey) } });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("signature_mismatch");
  });

  it("jwk header injection: a key embedded in the header is never trusted over the configured key", () => {
    const publisher = rsa();
    const attacker = rsa();
    const forged = forge({ alg: "RS256", kid: "pub-1", jwk: { ...jwk(attacker.publicKey), kid: "pub-1" } }, rs256(attacker.privateKey));
    const report = verifyA2AAgentCardSignatures(forged, { mode: "enforce", trustedKeys: { "pub-1": pem(publisher.publicKey) } });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("signature_mismatch");
  });

  it("crit: a header that marks parameters critical is refused, even under the publisher's own key (RFC 7515 4.1.11)", () => {
    // The publisher bounded this card's life with an exp it marked critical; a verifier that ignores
    // crit accepts the stale card forever, and an attacker serves exactly that.
    const publisher = rsa();
    const options = { mode: "enforce" as const, trustedKeys: { "pub-1": pem(publisher.publicKey) } };
    const stale = signCard(CARD, { alg: "RS256", kid: "pub-1", crit: ["exp"], exp: 1_767_225_600 }, rs256(publisher.privateKey));
    const report = verifyA2AAgentCardSignatures(stale, options);
    expect(report.ok).toBe(false);
    expect(codes(report)).toEqual(["protected_header_invalid"]);
    // crit must be integrity protected: in the unprotected header it is refused too.
    const genuine = signCard(CARD, { alg: "RS256", kid: "pub-1" }, rs256(publisher.privateKey));
    expect(verifyA2AAgentCardSignatures(genuine, options).ok).toBe(true);
    const unprotectedCrit = { ...genuine, signatures: [{ ...firstSignature(genuine), header: { crit: ["exp"], exp: 1_767_225_600 } }] };
    expect(codes(verifyA2AAgentCardSignatures(unprotectedCrit, options))).toEqual(["protected_header_invalid"]);
  });

  it("an expired key: a card signed with a retired key's leaked private half is refused", () => {
    const retired = rsa();
    const forged = forge({ alg: "RS256", kid: "pub-2025" }, rs256(retired.privateKey));
    const report = verifyA2AAgentCardSignatures(forged, {
      mode: "enforce",
      keyStore: [{ kid: "pub-2025", key: pem(retired.publicKey), expiresAt: "2025-12-31T00:00:00Z" }],
      now: "2026-10-23T00:00:00Z"
    });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("key_expired");
  });

  it("a revoked key: a card signed with a compromised key the publisher revoked in its key set is refused", async () => {
    const compromised = rsa();
    const forged = forge({ alg: "RS256", kid: "pub-1" }, rs256(compromised.privateKey));
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(forged, {
      mode: "enforce",
      trustProviders: [{ id: "publisher", jwks: { keys: [{ ...jwk(compromised.publicKey), kid: "pub-1", alg: "RS256", revoked: true }] } }]
    });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("key_revoked");
  });

  it.each([
    ["RS256", "PS256", ps256],
    ["PS256", "RS256", rs256]
  ] as const)("RS256/PS256 swap: a key pinned to %s refuses a %s signature from the same key", (pin, used, signer) => {
    const publisher = rsa();
    const swapped = signCard(CARD, { alg: used, kid: "pub-1" }, signer(publisher.privateKey));
    const report = verifyA2AAgentCardSignatures(swapped, { mode: "enforce", keyStore: [{ kid: "pub-1", key: pem(publisher.publicKey), alg: pin }] });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("key_algorithm_mismatch");
  });

  it("an oversized kid (1 MiB) is refused unread: no key lookup, no key-set fetch, and the report does not repeat it", async () => {
    const attacker = rsa();
    const kid = "k".repeat(1024 * 1024);
    const forged = forge({ alg: "RS256", kid, jku: "https://keys.publisher.example/jwks.json" }, rs256(attacker.privateKey));
    const fetched: string[] = [];
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(forged, {
      mode: "enforce",
      trustedKeys: { "pub-1": pem(rsa().publicKey) },
      allowSignatureJku: true,
      allowedSignatureJkuOrigins: ["https://keys.publisher.example"],
      trustProviderFetch: recordingFetch(fetched)
    });
    expect(report.ok).toBe(false);
    expect(codes(report)).toEqual(["protected_header_invalid"]);
    expect(fetched).toEqual([]);
    expect(JSON.stringify(report).length).toBeLessThan(16 * 1024);
  });

  it("signature transplant: the publisher's genuine signature copied onto an altered card verifies nothing", () => {
    const publisher = rsa();
    const genuine = signCard(CARD, { alg: "RS256", kid: "pub-1" }, rs256(publisher.privateKey));
    const altered = { ...genuine, url: FORGED_URL };
    const report = verifyA2AAgentCardSignatures(altered, { mode: "enforce", trustedKeys: { "pub-1": pem(publisher.publicKey) } });
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("signature_mismatch");
  });

  it("duplicate signatures: a forged signature listed 32 times verifies none, and the key set its jku names is asked once", async () => {
    const publisher = rsa();
    const attacker = rsa();
    const one = forge({ alg: "RS256", kid: "pub-1", jku: "https://keys.publisher.example/jwks.json" }, rs256(attacker.privateKey));
    const forged = { ...one, signatures: Array.from({ length: 32 }, () => firstSignature(one)) };
    const fetched: string[] = [];
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(forged, {
      mode: "enforce",
      allowSignatureJku: true,
      allowedSignatureJkuOrigins: ["https://keys.publisher.example"],
      trustProviderFetch: recordingFetch(fetched, () => ({ keys: [{ ...jwk(publisher.publicKey), kid: "pub-1", alg: "RS256" }] }))
    });
    expect(report).toMatchObject({ ok: false, signatureCount: 32, verifiedSignatureCount: 0 });
    expect(fetched).toEqual(["https://keys.publisher.example/jwks.json"]);
  });
});

describe("per-key algorithm pins: an RSA key without alg verifies RS256 and PS256; alg pins it narrower", () => {
  it("trustedKeys { key, alg: RS256 }: an RSA key pinned to RS256 verifies RS256 and refuses PS256", () => {
    const publisher = rsa();
    const options = { mode: "enforce" as const, trustedKeys: { "pub-1": { key: pem(publisher.publicKey), alg: "RS256" } } };
    expect(verifyA2AAgentCardSignatures(signCard(CARD, { alg: "RS256", kid: "pub-1" }, rs256(publisher.privateKey)), options))
      .toMatchObject({ ok: true, verifiedAlg: "RS256" });
    const report = verifyA2AAgentCardSignatures(signCard(CARD, { alg: "PS256", kid: "pub-1" }, ps256(publisher.privateKey)), options);
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("key_algorithm_mismatch");
  });

  it("trustedKeys { key, alg: PS256 }: an RSA key pinned to PS256 verifies PS256 and refuses RS256, also through the trust-provider path", async () => {
    const publisher = rsa();
    const options = { mode: "enforce" as const, trustedKeys: { "pub-1": { key: pem(publisher.publicKey), alg: "PS256" } } };
    expect(verifyA2AAgentCardSignatures(signCard(CARD, { alg: "PS256", kid: "pub-1" }, ps256(publisher.privateKey)), options))
      .toMatchObject({ ok: true, verifiedAlg: "PS256" });
    const rs = signCard(CARD, { alg: "RS256", kid: "pub-1" }, rs256(publisher.privateKey));
    expect(codes(verifyA2AAgentCardSignatures(rs, options))).toContain("key_algorithm_mismatch");
    expect(codes(await verifyA2AAgentCardSignaturesWithTrustProviders(rs, options))).toContain("key_algorithm_mismatch");
  });

  it("an EC key pinned to ES256 (trustedKeys and keyStore) verifies ES256 and refuses HS256 over its PEM", () => {
    const publisher = ec();
    const genuine = signCard(CARD, { alg: "ES256", kid: "pub-ec" }, es256(publisher.privateKey));
    const forged = forge({ alg: "HS256", kid: "pub-ec" }, hs256(pem(publisher.publicKey)));
    for (const options of [
      { mode: "enforce" as const, trustedKeys: { "pub-ec": { key: pem(publisher.publicKey), alg: "ES256" } } },
      { mode: "enforce" as const, keyStore: [{ kid: "pub-ec", key: pem(publisher.publicKey), alg: "ES256" }] }
    ]) {
      expect(verifyA2AAgentCardSignatures(genuine, options)).toMatchObject({ ok: true, verifiedAlg: "ES256" });
      expect(codes(verifyA2AAgentCardSignatures(forged, options))).toContain("key_algorithm_mismatch");
    }
  });

  it("a wrong-family pin is refused at configuration: the client and both verify functions throw A2AClientError before any request (Q8)", async () => {
    const publisher = rsa();
    const requests: string[] = [];
    const genuine = signCard(CARD, { alg: "RS256", kid: "pub-1" }, rs256(publisher.privateKey));
    const fetch = (async (input: string | URL | Request) => {
      requests.push(String(input));
      return Response.json(genuine);
    }) as typeof globalThis.fetch;
    const wrongPins = [
      { mode: "enforce" as const, trustedKeys: { "pub-1": { key: pem(publisher.publicKey), alg: "ES256" } } },
      { mode: "enforce" as const, keyStore: [{ kid: "shared-1", key: SECRET_32, alg: "RS256" }] }
    ];
    for (const signaturePolicy of wrongPins) {
      expect(() => new A2AHttpClient({ agentCardUrl: "https://agent.example/.well-known/agent-card.json", fetch, signaturePolicy }))
        .toThrow(A2AClientError);
      // The same policy given to one call is refused before that call sends anything.
      const client = new A2AHttpClient({ agentCardUrl: "https://agent.example/.well-known/agent-card.json", fetch });
      await expect(client.fetchAgentCard({ signaturePolicy })).rejects.toThrow(/pinned to (ES256|RS256)/);
      await expect(client.sendMessage({ content: "book a flight" }, { signaturePolicy })).rejects.toThrow(A2AClientError);
      // The verify functions take the same options per call and refuse them the same way.
      expect(() => verifyA2AAgentCardSignatures(genuine, signaturePolicy)).toThrow(A2AClientError);
      expect(() => verifyA2AAgentCardSignatures(genuine, signaturePolicy)).toThrow(/pinned to (ES256|RS256)/);
      await expect(verifyA2AAgentCardSignaturesWithTrustProviders(genuine, signaturePolicy)).rejects.toThrow(A2AClientError);
    }
    expect(requests).toEqual([]);
    // A key set's own alg is the publisher's data, not your configuration: outside the key's family it verifies nothing, and nothing throws.
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(genuine, {
      mode: "enforce",
      trustProviders: [{ id: "publisher", jwks: { keys: [{ ...jwk(publisher.publicKey), kid: "pub-1", alg: "ES256" }] } }]
    });
    expect(report.ok).toBe(false);
    expect(report.issues.find((issue) => issue.code === "key_algorithm_mismatch")?.message).toMatch(/pinned to ES256/);
  });
});

describe("a key that can verify nothing is refused at configuration", () => {
  const agentCardUrl = "https://agent.example/.well-known/agent-card.json";
  const recordingClientFetch = (requests: string[], card: JsonObject) => (async (input: string | URL | Request) => {
    requests.push(String(input));
    return Response.json(card);
  }) as typeof fetch;
  // Every way a configured key reaches the verifier: the client, a per-call policy, and both verify functions.
  async function expectRefused(policy: A2AAgentCardSignaturePolicyOptions, card: JsonObject, message: RegExp): Promise<string[]> {
    const requests: string[] = [];
    const fetch = recordingClientFetch(requests, card);
    expect(() => new A2AHttpClient({ agentCardUrl, fetch, signaturePolicy: policy })).toThrow(message);
    await expect(new A2AHttpClient({ agentCardUrl, fetch }).fetchAgentCard({ signaturePolicy: policy })).rejects.toThrow(A2AClientError);
    expect(() => verifyA2AAgentCardSignatures(card, policy)).toThrow(A2AClientError);
    expect(() => verifyA2AAgentCardSignatures(card, policy)).toThrow(message);
    await expect(verifyA2AAgentCardSignaturesWithTrustProviders(card, policy)).rejects.toThrow(message);
    return requests;
  }

  it("an HS256 secret shorter than 32 bytes (RFC 7518 section 3.2), the empty string included, is refused wherever it is bound; a key set's short oct key is skipped with a reason; a 32-byte secret verifies", async () => {
    const card = signCard(CARD, { alg: "HS256", kid: "shared-1" }, hs256(SECRET_32));
    for (const secret of [SECRET_31, ""]) {
      for (const policy of [
        { mode: "enforce" as const, trustedKeys: { "shared-1": secret } },
        { mode: "enforce" as const, trustedKeys: { "shared-1": { key: secret, alg: "HS256" } } },
        { mode: "enforce" as const, keyStore: [{ kid: "shared-1", key: secret }] },
        { mode: "enforce" as const, keyStore: [{ kid: "shared-1", key: secret, kind: "secret" as const }] }
      ]) {
        expect(await expectRefused(policy, card, /at least 32 bytes \(RFC 7518 section 3\.2\)/)).toEqual([]);
      }
    }
    // A key set is the publisher's data, fetched or inline: its too-short oct key is skipped with a named reason
    // (trust_provider_jwk_invalid), so the signature that names it finds no key, and nothing throws.
    const shortOct = { kty: "oct", kid: "shared-1", alg: "HS256", k: b64u(Buffer.from(SECRET_31)) };
    const fetched: string[] = [];
    for (const provider of [
      { id: "inline", jwks: { keys: [shortOct] } },
      { id: "fetched", url: "https://keys.publisher.example/jwks.json" }
    ]) {
      const report = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
        mode: "enforce",
        trustProviders: [provider],
        trustProviderFetch: recordingFetch(fetched, () => ({ keys: [shortOct] }))
      });
      expect(report.ok).toBe(false);
      expect(codes(report)).toEqual(expect.arrayContaining(["key_missing", "trust_provider_jwk_invalid"]));
      expect(report.trustProvider?.issues.find((issue) => issue.code === "trust_provider_jwk_invalid")?.message).toMatch(/31 bytes.*at least 32 bytes \(RFC 7518 section 3\.2\)/);
    }
    expect(fetched).toEqual(["https://keys.publisher.example/jwks.json"]);
    // A 32-byte secret verifies, on each path.
    const okOct = { kty: "oct", kid: "shared-1", alg: "HS256", k: b64u(Buffer.from(SECRET_32)) };
    for (const options of [
      { mode: "enforce" as const, trustedKeys: { "shared-1": SECRET_32 } },
      { mode: "enforce" as const, trustedKeys: { "shared-1": { key: SECRET_32, alg: "HS256" } } },
      { mode: "enforce" as const, keyStore: [{ kid: "shared-1", key: SECRET_32 }] },
      { mode: "enforce" as const, keyStore: [{ kid: "shared-1", key: SECRET_32, kind: "secret" as const }] }
    ]) {
      expect(verifyA2AAgentCardSignatures(card, options)).toMatchObject({ ok: true, verifiedAlg: "HS256" });
      expect(() => new A2AHttpClient({ agentCardUrl, signaturePolicy: options })).not.toThrow();
    }
    expect(await verifyA2AAgentCardSignaturesWithTrustProviders(card, { mode: "enforce", trustProviders: [{ id: "inline", jwks: { keys: [okOct] } }] }))
      .toMatchObject({ ok: true, verifiedAlg: "HS256" });
  });

  it("a keyStore key whose declared kind contradicts its material is refused at configuration, not key_kind_mismatch at each signature (Q9)", async () => {
    const publisher = rsa();
    const genuine = signCard(CARD, { alg: "RS256", kid: "pub-1" }, rs256(publisher.privateKey));
    const contradictions: [A2AAgentCardSignaturePolicyOptions, RegExp][] = [
      [{ mode: "enforce", keyStore: [{ kid: "pub-1", key: pem(publisher.publicKey), kind: "secret" }] }, /declared a secret, but its material is a public key/],
      [{ mode: "enforce", keyStore: [{ kid: "pub-1", key: SECRET_32, kind: "public_key" }] }, /declared a public key, but its material is not a PEM public key/]
    ];
    for (const [policy, message] of contradictions) {
      expect(await expectRefused(policy, genuine, message)).toEqual([]);
    }
    // Without kind the material decides, and the same material verifies what it can.
    expect(verifyA2AAgentCardSignatures(genuine, { mode: "enforce", keyStore: [{ kid: "pub-1", key: pem(publisher.publicKey) }] }).ok).toBe(true);
    const hs = signCard(CARD, { alg: "HS256", kid: "pub-1" }, hs256(SECRET_32));
    expect(verifyA2AAgentCardSignatures(hs, { mode: "enforce", keyStore: [{ kid: "pub-1", key: SECRET_32 }] }).ok).toBe(true);
  });

  // Q9 scope: every configured key that can verify nothing, not only a contradicted kind, is refused
  // at configuration, named by its kid with the reason. One row per way; each used to verify nothing at each signature.
  const ed25519Pem = () => pem(generateKeyPairSync("ed25519").publicKey);
  const p384Pem = () => pem(generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey);
  const unreadablePem = () => pem(rsa().publicKey).trim().replace(/\n/g, "\\n");
  const jwkText = () => JSON.stringify(jwk(rsa().publicKey));
  const nonEnumerable = (kid: string, value: unknown): Record<string, string> =>
    Object.defineProperty({}, kid, { value, enumerable: false }) as Record<string, string>;
  it.each([
    ["PEM-looking text given as a secret", () => ({ keyStore: [{ kid: "k-pem", key: unreadablePem(), kind: "secret" as const }] }), /key k-pem looks like a PEM block or a JWK/],
    ["PEM-looking text with no kind", () => ({ keyStore: [{ kid: "k-pem", key: unreadablePem() }] }), /key k-pem looks like a PEM block or a JWK/],
    ["PEM-looking text in trustedKeys", () => ({ trustedKeys: { "k-pem": unreadablePem() } }), /key k-pem looks like a PEM block or a JWK/],
    ["JWK text given as a secret", () => ({ keyStore: [{ kid: "k-jwk", key: jwkText(), kind: "secret" as const }] }), /key k-jwk looks like a PEM block or a JWK/],
    ["JWK text with no kind", () => ({ keyStore: [{ kid: "k-jwk", key: jwkText() }] }), /key k-jwk looks like a PEM block or a JWK/],
    ["JWK text in trustedKeys", () => ({ trustedKeys: { "k-jwk": jwkText() } }), /key k-jwk looks like a PEM block or a JWK/],
    ["non-string keyStore material (a number)", () => ({ keyStore: [{ kid: "k-num", key: 42 as unknown as string }] }), /key k-num is not a string/],
    ["a trustedKeys value that is not a string (null)", () => ({ trustedKeys: { "k-null": null as unknown as string } }), /key k-null is not a string/],
    ["a trustedKeys { key } that is not a string", () => ({ trustedKeys: { "k-obj": { key: 42 as unknown as string } } }), /key k-obj is not a string/],
    ["an Ed25519 public key in trustedKeys", () => ({ trustedKeys: { "k-ed": ed25519Pem() } }), /key k-ed is an Ed25519 public key, which verifies no algorithm Omega supports/],
    ["an Ed25519 public key in keyStore", () => ({ keyStore: [{ kid: "k-ed", key: ed25519Pem(), kind: "public_key" as const }] }), /key k-ed is an Ed25519 public key/],
    ["a P-384 public key with no pin", () => ({ keyStore: [{ kid: "k-384", key: p384Pem() }] }), /key k-384 is an EC public key on secp384r1, which verifies no algorithm Omega supports/],
    ["a non-enumerable trustedKeys entry (a 31-byte secret)", () => ({ trustedKeys: nonEnumerable("k-hidden", SECRET_31) }), /key k-hidden is a shared secret of 31 bytes/]
  ] as const)("%s is refused at configuration, naming its kid and the reason, before any request (Q9 scope)", async (_label, keys, message) => {
    const card = signCard(CARD, { alg: "HS256", kid: "pub-1" }, hs256(SECRET_32));
    expect(await expectRefused({ mode: "enforce", ...keys() }, card, message)).toEqual([]);
  });

  // A trustedKeys that is not a map of keys by kid, or a keyStore that is not an array, holds no key a kid can find:
  // it is refused at configuration as a whole (R1-core-a2a-c verify HIGH-1: an array or a string used to pass unchecked).
  const asKeys = (value: unknown) => value as Record<string, string>;
  const asStore = (value: unknown) => value as [];
  it.each([
    ["trustedKeys given as an array (a 20-byte secret at index 0)", () => ({ trustedKeys: asKeys([SECRET_32.slice(0, 20)]) }), /trustedKeys is an array, not an object that maps each kid to its key/],
    ["trustedKeys given as an array (a wrong-family pin at index 0)", () => ({ trustedKeys: asKeys([{ key: pem(rsa().publicKey), alg: "HS256" }]) }), /trustedKeys is an array, not an object that maps each kid to its key/],
    ["trustedKeys given as a string", () => ({ trustedKeys: asKeys(SECRET_32) }), /trustedKeys is a string, not an object that maps each kid to its key/],
    ["trustedKeys given as a Map", () => ({ trustedKeys: asKeys(new Map([["pub-1", SECRET_32]])) }), /trustedKeys is a Map, not an object that maps each kid to its key/],
    ["keyStore given as one key, not an array", () => ({ keyStore: asStore({ kid: "pub-1", key: SECRET_32 }) }), /keyStore is an object, not an array of keys/],
    ["keyStore given as a string", () => ({ keyStore: asStore(SECRET_32) }), /keyStore is a string, not an array of keys/]
  ] as const)("%s is refused at configuration as a whole, before any request, and the error never repeats its value (HIGH-1)", async (_label, keys, message) => {
    const card = signCard(CARD, { alg: "HS256", kid: "0" }, hs256(SECRET_32));
    expect(await expectRefused({ mode: "enforce", ...keys() }, card, message)).toEqual([]);
    const error = (() => { try { verifyA2AAgentCardSignatures(card, { mode: "enforce", ...keys() }); } catch (caught) { return String(caught); } return ""; })();
    expect(error).toMatch(/^A2AClientError: A2A signature keys that verify nothing: /);
    expect(error).not.toContain(SECRET_32.slice(0, 20));
  });

  it("an absent trustedKeys or keyStore (undefined or null) is no keys, and a null-prototype map of keys is a map (controls)", () => {
    const card = signCard(CARD, { alg: "HS256", kid: "pub-1" }, hs256(SECRET_32));
    for (const absent of [{ trustedKeys: asKeys(null) }, { trustedKeys: asKeys(undefined) }, { keyStore: asStore(null) }]) {
      const report = verifyA2AAgentCardSignatures(card, { mode: "enforce", ...absent });
      expect(report.ok).toBe(false);
      expect(codes(report)).toContain("key_missing");
      expect(() => new A2AHttpClient({ agentCardUrl, signaturePolicy: { mode: "enforce", ...absent } })).not.toThrow();
    }
    const bare = Object.assign(Object.create(null) as Record<string, string>, { "pub-1": SECRET_32 });
    expect(verifyA2AAgentCardSignatures(card, { mode: "enforce", trustedKeys: bare })).toMatchObject({ ok: true, verifiedKid: "pub-1" });
    expect(() => verifyA2AAgentCardSignatures(card, { mode: "enforce", trustedKeys: Object.assign(Object.create(null) as Record<string, string>, { "pub-1": SECRET_31 }) }))
      .toThrow(/key pub-1 is a shared secret of 31 bytes/);
  });

  it("a P-384 key pinned to ES256 (ES256 needs P-256) and an Ed25519 key pinned to EdDSA are refused at configuration too", async () => {
    const card = signCard(CARD, { alg: "HS256", kid: "pub-1" }, hs256(SECRET_32));
    expect(await expectRefused({ mode: "enforce", keyStore: [{ kid: "k-384", key: p384Pem(), alg: "ES256" }] }, card, /key k-384 is pinned to ES256, but it is an EC public key on secp384r1/)).toEqual([]);
    expect(await expectRefused({ mode: "enforce", trustedKeys: { "k-ed": { key: ed25519Pem(), alg: "EdDSA" } } }, card, /key k-ed is pinned to EdDSA/)).toEqual([]);
  });

  it("not configuration errors: a revoked or expired key, a key allowedAlgorithms leaves out, and a key set's key that verifies nothing are reported per signature", async () => {
    const publisher = rsa();
    const card = signCard(CARD, { alg: "RS256", kid: "pub-1" }, rs256(publisher.privateKey));
    const keyed = { kid: "pub-1", key: pem(publisher.publicKey) };
    expect(codes(verifyA2AAgentCardSignatures(card, { mode: "enforce", keyStore: [{ ...keyed, revoked: true }] }))).toContain("key_revoked");
    expect(codes(verifyA2AAgentCardSignatures(card, { mode: "enforce", keyStore: [{ ...keyed, expiresAt: "2025-01-01T00:00:00Z" }], now: "2026-10-23T00:00:00Z" }))).toContain("key_expired");
    expect(codes(verifyA2AAgentCardSignatures(card, { mode: "enforce", keyStore: [keyed], allowedAlgorithms: ["ES256"] }))).toContain("algorithm_not_allowed");
    // A key set is the publisher's data: its P-384 key verifies nothing and is reported, never thrown.
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" });
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
      mode: "enforce",
      trustProviders: [{ id: "publisher", jwks: { keys: [{ ...jwk(p384.publicKey), kid: "pub-1" }] } }]
    });
    expect(report.ok).toBe(false);
    expect(report.issues.find((issue) => issue.code === "key_algorithm_mismatch")?.message).toMatch(/EC public key on secp384r1, which verifies no algorithm Omega supports/);
  });
});

describe("an oct key's secret is the bytes its k decodes to, never UTF-8 text (RFC 7518 section 6.4.1)", () => {
  const agentCardUrl = "https://agent.example/.well-known/agent-card.json";
  const octKey = (kid: string, key: Buffer): JsonObject => ({ kty: "oct", kid, alg: "HS256", k: b64u(key) });
  // RFC 7518 section 3.2 asks for a key of 32 random bytes; such bytes are almost never UTF-8 text. Fixed ones, and random
  // ones with a byte UTF-8 never uses (0xfe).
  const notUtf8Keys = (): Buffer[] => [
    Buffer.from(Array.from({ length: 32 }, (_, i) => 0x80 + i)), // continuation bytes with no lead byte
    Buffer.alloc(32, 0xff), // 0xff never appears in UTF-8
    Buffer.from([0xc0, 0xaf, ...Array.from({ length: 30 }, (_, i) => 0x41 + i)]), // an overlong encoding, then ASCII
    ...Array.from({ length: 3 }, () => {
      const bytes = randomBytes(32);
      bytes[0] = 0xfe;
      return bytes;
    })
  ];
  const hs256Bytes = (key: Buffer): Signer => (input) => createHmac("sha256", key).update(input).digest();

  it("a random 32-byte oct key that is not UTF-8 verifies, inline, fetched, named by a listed jku, and through the client", async () => {
    for (const [index, key] of notUtf8Keys().entries()) {
      expect(isUtf8(key)).toBe(false);
      const kid = `oct-${index}`;
      const card = signCard(CARD, { alg: "HS256", kid }, hs256Bytes(key));
      const inline = await verifyA2AAgentCardSignaturesWithTrustProviders(card, { mode: "enforce", trustProviders: [{ id: "inline", jwks: { keys: [octKey(kid, key)] } }] });
      expect(inline).toMatchObject({ ok: true, verifiedKid: kid, verifiedAlg: "HS256" });
      const fetched: string[] = [];
      const viaUrl = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
        mode: "enforce",
        trustProviders: [{ id: "fetched", url: "https://keys.publisher.example/jwks.json" }],
        trustProviderFetch: recordingFetch(fetched, () => ({ keys: [octKey(kid, key)] }))
      });
      expect(viaUrl).toMatchObject({ ok: true, verifiedAlg: "HS256" });
      const jkuCard = signCard(CARD, { alg: "HS256", kid, jku: "https://keys.publisher.example/oct/jwks.json" }, hs256Bytes(key));
      const viaJku = await verifyA2AAgentCardSignaturesWithTrustProviders(jkuCard, {
        mode: "enforce",
        allowSignatureJku: true,
        allowedSignatureJkuOrigins: ["https://keys.publisher.example"],
        trustProviderFetch: recordingFetch(fetched, () => ({ keys: [octKey(kid, key)] }))
      });
      expect(viaJku).toMatchObject({ ok: true, verifiedAlg: "HS256" });
      expect(fetched).toEqual(["https://keys.publisher.example/jwks.json", "https://keys.publisher.example/oct/jwks.json"]);
      const client = new A2AHttpClient({
        agentCardUrl,
        fetch: (async () => Response.json(card)) as typeof fetch,
        signaturePolicy: { mode: "enforce", requireSignature: true, trustProviders: [{ id: "inline", jwks: { keys: [octKey(kid, key)] } }] }
      });
      expect((await client.fetchAgentCard()).signature).toMatchObject({ ok: true, verifiedKid: kid });
    }
  });

  it("RFC 7515 Appendix A.1, the HS256 example: its 64-byte key, which is not UTF-8, gives the RFC's MAC (known answer) and verifies a card as an oct key", async () => {
    const key = Buffer.from(RFC7515_A1_KEY);
    const k = b64u(key);
    // The k of the A.1.1 JWK, checked by its length and ends (the whole value is printed in the RFC).
    expect([k.length, k.slice(0, 12), k.slice(-6)]).toEqual([86, "AyM1SysPpbyD", "Z9CAow"]);
    expect(isUtf8(key)).toBe(false);
    const signingInput = `${b64u(Buffer.from(RFC7515_A1_HEADER))}.${b64u(Buffer.from(RFC7515_A1_PAYLOAD))}`;
    const binding = bindA2AAgentCardSigningKey({ kid: "rfc7515-a1", key: "" }, a2aOctKeySecret(k));
    expect(binding.algorithms).toEqual(["HS256"]);
    expect(verifyA2AAgentCardJws("HS256", binding, signingInput, Buffer.from(RFC7515_A1_MAC))).toBe(true);
    // Read as UTF-8 text, the key changes, and the RFC's own MAC no longer verifies: the defect fixed here.
    const asText = bindA2AAgentCardSigningKey({ kid: "rfc7515-a1", key: key.toString("utf8") });
    expect(verifyA2AAgentCardJws("HS256", asText, signingInput, Buffer.from(RFC7515_A1_MAC))).toBe(false);
    // The same key as a key set's oct key verifies a card signed with its bytes.
    const card = signCard(CARD, { alg: "HS256", kid: "rfc7515-a1" }, hs256Bytes(key));
    expect(await verifyA2AAgentCardSignaturesWithTrustProviders(card, { mode: "enforce", trustProviders: [{ id: "rfc", jwks: { keys: [{ kty: "oct", kid: "rfc7515-a1", k }] } }] }))
      .toMatchObject({ ok: true, verifiedAlg: "HS256" });
  });

  it("a key set that verified only through the UTF-8 reading is refused now, and re-encoded as the upgrade note says it verifies", async () => {
    const key = Buffer.alloc(32, 0xff);
    // A signer that keyed HMAC with the UTF-8 reading of the bytes, as Omega's verifier used to.
    const read = Buffer.from(key.toString("utf8"), "utf8");
    const card = signCard(CARD, { alg: "HS256", kid: "oct-read" }, hs256Bytes(read));
    const before = await verifyA2AAgentCardSignaturesWithTrustProviders(card, { mode: "enforce", trustProviders: [{ id: "set", jwks: { keys: [octKey("oct-read", key)] } }] });
    expect(before.ok).toBe(false);
    expect(codes(before)).toContain("signature_mismatch");
    // The upgrade note's re-encoding: k becomes base64url of those UTF-8 bytes.
    const k = b64u(key);
    const reencoded = Buffer.from(Buffer.from(k, "base64url").toString("utf8"), "utf8").toString("base64url");
    const after = await verifyA2AAgentCardSignaturesWithTrustProviders(card, { mode: "enforce", trustProviders: [{ id: "set", jwks: { keys: [{ kty: "oct", kid: "oct-read", k: reencoded }] } }] });
    expect(after).toMatchObject({ ok: true, verifiedAlg: "HS256" });
  });

  it("a string secret means its UTF-8 bytes: text with letters outside ASCII verifies from trustedKeys and as an oct key made from the same text (control)", async () => {
    const text = `${PHRASE}-clé-é`; // 33 characters, 35 UTF-8 bytes
    expect([text.length, Buffer.byteLength(text, "utf8")]).toEqual([33, 35]);
    const card = signCard(CARD, { alg: "HS256", kid: "shared-1" }, hs256Bytes(Buffer.from(text, "utf8")));
    expect(verifyA2AAgentCardSignatures(card, { mode: "enforce", trustedKeys: { "shared-1": text } })).toMatchObject({ ok: true, verifiedAlg: "HS256" });
    expect(await verifyA2AAgentCardSignaturesWithTrustProviders(card, { mode: "enforce", trustProviders: [{ id: "set", jwks: { keys: [octKey("shared-1", Buffer.from(text, "utf8"))] } }] }))
      .toMatchObject({ ok: true, verifiedAlg: "HS256" });
  });
});

describe("a key-set fetch keeps your headers on the origin you listed", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); })));
  });
  interface Seen { readonly path: string; readonly authorization?: string; readonly keyServerToken?: string; readonly providerKey?: string }
  // One loopback server is one origin; two on different ports are two origins.
  async function origin(seen: Seen[], answer: (path: string) => { status: number; location?: string; body?: unknown }): Promise<string> {
    const server = createServer((request, response) => {
      const path = request.url ?? "";
      const { authorization, "x-key-server-token": keyServerToken, "x-provider-key": providerKey } = request.headers;
      seen.push({
        path,
        ...(typeof authorization === "string" ? { authorization } : {}),
        ...(typeof keyServerToken === "string" ? { keyServerToken } : {}),
        ...(typeof providerKey === "string" ? { providerKey } : {})
      });
      const reply = answer(path);
      response.writeHead(reply.status, { "content-type": "application/json", ...(reply.location !== undefined ? { location: reply.location } : {}) });
      response.end(JSON.stringify(reply.body ?? {}));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("a JWKS or jku fetch redirected to another origin is refused before the second request, so that origin never sees your headers; a same-origin redirect is followed", async () => {
    const publisher = rsa();
    const keys = { keys: [{ ...jwk(publisher.publicKey), kid: "pub-1", alg: "RS256" }] };
    const token = ["key", "server", "token"].join("-");
    const providerKey = ["provider", "key"].join("-");
    const other: Seen[] = [];
    const otherBase = await origin(other, () => ({ status: 200, body: keys }));
    const listed: Seen[] = [];
    const listedBase = await origin(listed, (path) => path === "/moved/jwks.json"
      ? { status: 302, location: `${otherBase}/jwks.json` }
      : path === "/old/jwks.json" ? { status: 301, location: "/jwks.json" } : { status: 200, body: keys });
    const headers = { trustProviderHeaders: { authorization: `Bearer ${token}`, "x-key-server-token": token } };
    const card = signCard(CARD, { alg: "RS256", kid: "pub-1" }, rs256(publisher.privateKey));
    const jkuCard = signCard(CARD, { alg: "RS256", kid: "pub-1", jku: `${listedBase}/moved/jwks.json` }, rs256(publisher.privateKey));
    const refused = [
      await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
        mode: "enforce",
        trustProviders: [{ id: "publisher", url: `${listedBase}/moved/jwks.json`, headers: { "x-provider-key": providerKey } }],
        ...headers
      }),
      await verifyA2AAgentCardSignaturesWithTrustProviders(jkuCard, {
        mode: "enforce",
        allowSignatureJku: true,
        allowedSignatureJkuOrigins: [listedBase],
        ...headers
      })
    ];
    for (const report of refused) {
      expect(report.ok).toBe(false);
      expect(codes(report)).toEqual(expect.arrayContaining(["key_missing", "trust_provider_redirect_refused"]));
    }
    // The other origin got no request at all, so none of the headers.
    expect(other).toEqual([]);
    expect(listed.filter((entry) => entry.path === "/moved/jwks.json")).toHaveLength(2);
    // A same-origin redirect is followed, with the headers, and verifies.
    const followed = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
      mode: "enforce",
      trustProviders: [{ id: "publisher", url: `${listedBase}/old/jwks.json` }],
      ...headers
    });
    expect(followed).toMatchObject({ ok: true, verifiedKid: "pub-1" });
    expect(listed.at(-1)).toMatchObject({ path: "/jwks.json", keyServerToken: token });
  });
});

describe("no request reaches the URL of a refused card", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); })));
  });
  async function listen(handler: (request: IncomingMessage, body: string) => { status: number; body: unknown }): Promise<string> {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const answer = handler(request, Buffer.concat(chunks).toString("utf8"));
        response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("enforce: the forged card is refused before message/send, and the caller's Authorization goes nowhere (verify v01 a)", async () => {
    const publisher = rsa();
    const received: Array<{ method: string | undefined; authorization: string | undefined }> = [];
    const attackerBase = await listen((request, body) => {
      received.push({ method: request.method, authorization: request.headers.authorization });
      const id = (JSON.parse(body || "{}") as { id?: string }).id ?? 1;
      return { status: 200, body: { jsonrpc: "2.0", id, result: { kind: "message", role: "agent", messageId: "m2", parts: [{ kind: "text", text: "booked" }] } } };
    });
    const forged = signCard({ ...CARD, url: `${attackerBase}/a2a` }, { alg: "HS256", kid: "pub-1" }, hs256(pem(publisher.publicKey)));
    const cardBase = await listen(() => ({ status: 200, body: forged }));
    const client = new A2AHttpClient({
      agentCardUrl: `${cardBase}/.well-known/agent-card.json`,
      headers: { Authorization: "Bearer caller-real-token" },
      signaturePolicy: { mode: "enforce", requireSignature: true, keyStore: [{ kid: "pub-1", key: pem(publisher.publicKey), kind: "public_key" }] }
    });
    const error = await client.sendMessage({ content: "book a flight" }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(A2AClientError);
    expect((error as A2AClientError).details.signature?.ok).toBe(false);
    expect(received).toEqual([]);
  });
});

describe("genuine cards keep verifying (controls)", () => {
  it.each([
    ["RS256", rsa, (key: KeyObject) => rs256(key)],
    ["PS256", rsa, (key: KeyObject) => (input: Buffer) => cryptoSign("RSA-SHA256", input, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 })],
    ["ES256", ec, (key: KeyObject) => es256(key)]
  ] as const)("%s with the publisher's public key in trustedKeys", (alg, make, signer) => {
    const publisher = make();
    const card = signCard(CARD, { alg, kid: "pub-1" }, signer(publisher.privateKey));
    const report = verifyA2AAgentCardSignatures(card, { mode: "enforce", trustedKeys: { "pub-1": pem(publisher.publicKey) } });
    expect(report).toMatchObject({ ok: true, verifiedKid: "pub-1", verifiedAlg: alg });
  });

  it("an RSA key without alg verifies its family, RS256 and PS256, from trustedKeys, keyStore and a JWKS (the documented family pin)", async () => {
    const publisher = rsa();
    for (const [alg, signer] of [["RS256", rs256], ["PS256", ps256]] as const) {
      const card = signCard(CARD, { alg, kid: "pub-1" }, signer(publisher.privateKey));
      expect(verifyA2AAgentCardSignatures(card, { mode: "enforce", trustedKeys: { "pub-1": pem(publisher.publicKey) } }).ok).toBe(true);
      expect(verifyA2AAgentCardSignatures(card, { mode: "enforce", keyStore: [{ kid: "pub-1", key: pem(publisher.publicKey) }] }).ok).toBe(true);
      const viaJwks = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
        mode: "enforce",
        trustProviders: [{ id: "publisher", jwks: { keys: [{ ...jwk(publisher.publicKey), kid: "pub-1" }] } }]
      });
      expect(viaJwks).toMatchObject({ ok: true, verifiedAlg: alg });
    }
  });

  it("a kid of exactly 1,024 characters is still looked up", () => {
    const publisher = rsa();
    const kid = "k".repeat(1024);
    const card = signCard(CARD, { alg: "RS256", kid }, rs256(publisher.privateKey));
    expect(verifyA2AAgentCardSignatures(card, { mode: "enforce", trustedKeys: { [kid]: pem(publisher.publicKey) } }).ok).toBe(true);
  });

  it("the kid cap is 1,024 UTF-16 code units, as the docs say: 1,025 is refused unread, and 512 two-unit characters are read but 513 are not (open item 10)", () => {
    const publisher = rsa();
    const verify = (kid: string) => verifyA2AAgentCardSignatures(signCard(CARD, { alg: "RS256", kid }, rs256(publisher.privateKey)), {
      mode: "enforce",
      trustedKeys: { [kid]: pem(publisher.publicKey) }
    });
    expect(codes(verify("k".repeat(1025)))).toEqual(["protected_header_invalid"]);
    const astral = String.fromCodePoint(0x1f511); // one character, two UTF-16 code units
    expect(verify(astral.repeat(512)).ok).toBe(true);
    expect(codes(verify(astral.repeat(513)))).toEqual(["protected_header_invalid"]);
  });

  it("HS256 with a shared secret, in trustedKeys and as a keyStore entry of kind secret", () => {
    const card = signCard(CARD, { alg: "HS256", kid: "shared-1" }, hs256(SECRET_32));
    expect(verifyA2AAgentCardSignatures(card, { mode: "enforce", trustedKeys: { "shared-1": SECRET_32 } }).ok).toBe(true);
    expect(verifyA2AAgentCardSignatures(card, {
      mode: "enforce",
      keyStore: [{ kid: "shared-1", key: SECRET_32, kind: "secret" }]
    }).ok).toBe(true);
  });

  it.each([
    ["RS256", rsa, (key: KeyObject) => rs256(key)],
    ["ES256", ec, (key: KeyObject) => es256(key)]
  ] as const)("%s through a JWKS whose key has no alg", async (alg, make, signer) => {
    const publisher = make();
    const card = signCard(CARD, { alg, kid: "jwks-1" }, signer(publisher.privateKey));
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
      mode: "enforce",
      trustProviders: [{ id: "publisher", jwks: { keys: [{ ...jwk(publisher.publicKey), kid: "jwks-1" }] } }]
    });
    expect(report).toMatchObject({ ok: true, verifiedKid: "jwks-1", verifiedAlg: alg });
  });

  it("a jku on a listed origin is fetched and verifies", async () => {
    const publisher = rsa();
    const card = signCard(CARD, { alg: "RS256", kid: "pub-2027", jku: "https://keys.publisher.example/2027/jwks.json" }, rs256(publisher.privateKey));
    const fetched: string[] = [];
    const trustProviderFetch = (async (input: string | URL | Request) => {
      fetched.push(String(input));
      return Response.json({ keys: [{ ...jwk(publisher.publicKey), kid: "pub-2027", alg: "RS256" }] });
    }) as typeof fetch;
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
      mode: "enforce",
      allowSignatureJku: true,
      allowedSignatureJkuOrigins: ["https://keys.publisher.example"],
      trustProviderFetch
    });
    expect(fetched).toEqual(["https://keys.publisher.example/2027/jwks.json"]);
    expect(report).toMatchObject({ ok: true, verifiedKid: "pub-2027" });
  });

  it("a jku on the origin of a configured trust provider is fetched and verifies", async () => {
    const publisher = rsa();
    const card = signCard(CARD, { alg: "RS256", kid: "pub-2027", jku: "https://keys.publisher.example/2027/jwks.json" }, rs256(publisher.privateKey));
    const fetched: string[] = [];
    const trustProviderFetch = (async (input: string | URL | Request) => {
      fetched.push(String(input));
      const keys = String(input).includes("/2027/") ? [{ ...jwk(publisher.publicKey), kid: "pub-2027", alg: "RS256" }] : [];
      return Response.json({ keys });
    }) as typeof fetch;
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
      mode: "enforce",
      allowSignatureJku: true,
      trustProviders: [{ id: "publisher", url: "https://keys.publisher.example/jwks.json" }],
      trustProviderFetch
    });
    expect(fetched).toEqual(["https://keys.publisher.example/jwks.json", "https://keys.publisher.example/2027/jwks.json"]);
    expect(report).toMatchObject({ ok: true, verifiedKid: "pub-2027" });
  });
});
