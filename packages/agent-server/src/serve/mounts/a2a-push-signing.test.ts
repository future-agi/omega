import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cardSigningKey, publicJwk } from "./a2a-card.js";
import { PUSH_SIGNATURE_HEADER, pushJwks, signPushRequest, verifyPushRequest } from "./a2a-push-signing.js";

const NOW = 1_800_000_000_123;
const IAT = Math.floor(NOW / 1000);
const BODY = '{ "message": "café", "count": 1 }\n';
const key = { ...generateKeyPairSync("ed25519"), kid: "synthetic-push-test-key" };
const jwks = () => ({ keys: [publicJwk(key)] });
const header = () => ({ alg: "EdDSA", typ: "JWT", kid: key.kid });
const claims = () => ({ iat: IAT, exp: IAT + 300, jti: "synthetic-test-id",
  request_body_sha256: createHash("sha256").update(BODY, "utf8").digest("hex") });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
// Independent signer makes negative claim/header cases cryptographically valid.
const signed = (h: unknown = header(), c: unknown = claims()) => {
  const input = `${encode(h)}.${encode(c)}`;
  return `${input}.${sign(null, Buffer.from(input, "ascii"), key.privateKey).toString("base64url")}`;
};
const own = (value: unknown, name: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, name)
  ? (value as Record<string, unknown>)[name] : undefined;
const rejected = (jwt: string, body = BODY, keys: unknown = jwks(), now = NOW) => {
  const result = verifyPushRequest(jwt, body, keys, now);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason.length).toBeGreaterThan(0);
};

// RED tests authored first; execution and package build/typecheck belong on the cloud runner.
describe("A2A push request signing", () => {
  it("round trips an exact UTF-8 body with an injected key and deterministic clock", () => {
    expect(verifyPushRequest(signPushRequest(BODY, NOW, key), BODY, pushJwks(key), NOW)).toEqual({ ok: true });
  });

  it("emits an independently verifiable Ed25519 compact JWT with the required claims", () => {
    const jwt = signPushRequest(BODY, NOW, key), parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [h, c, s] = parts as [string, string, string];
    expect(JSON.parse(Buffer.from(h, "base64url").toString("utf8"))).toEqual(header());
    const payload: unknown = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    expect(payload).toEqual({ ...claims(), jti: expect.any(String) });
    expect(own(payload, "jti")).toMatch(/^[0-9a-f-]{36}$/);
    expect(verify(null, Buffer.from(`${h}.${c}`, "ascii"), key.publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(verifyPushRequest(signed(), BODY, jwks(), NOW)).toEqual({ ok: true });
  });

  it("uses the card process key and publishes only its public JWK", () => {
    const publicKeys = pushJwks();
    expect(publicKeys).toEqual({ keys: [publicJwk(cardSigningKey())] });
    expect(publicKeys.keys[0]).not.toHaveProperty("d");
    expect(pushJwks(key)).toEqual(jwks());
    expect(createPublicKey({ key: publicJwk(key), format: "jwk" }).asymmetricKeyType).toBe("ed25519");
    expect(verifyPushRequest(signPushRequest(BODY, NOW), BODY, publicKeys, NOW)).toEqual({ ok: true });
  });

  it("uses a separate signature header without overwriting receiver Authorization", () => {
    expect(PUSH_SIGNATURE_HEADER).toBe("X-A2A-Notification-Signature");
    const headers = new Headers({ Authorization: "Bearer synthetic-receiver-value" });
    headers.set(PUSH_SIGNATURE_HEADER, signPushRequest(BODY, NOW, key));
    expect(headers.get("Authorization")).toBe("Bearer synthetic-receiver-value");
  });

  it("generates a different jti for each request even at the same clock time", () => {
    const id = (jwt: string) => own(JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")), "jti");
    expect(id(signPushRequest(BODY, NOW, key))).not.toBe(id(signPushRequest(BODY, NOW, key)));
  });

  it("rejects tampered bodies including whitespace and Unicode normalization changes", () => {
    const jwt = signPushRequest(BODY, NOW, key);
    for (const body of [BODY.trim(), BODY.replace("1", "2"), BODY.replace("é", "é"), ""]) rejected(jwt, body);
  });

  it("rejects tampered signatures and payloads", () => {
    const [h, c, s] = signed().split(".") as [string, string, string];
    const bytes = Buffer.from(s, "base64url"); bytes[0] = bytes[0]! ^ 1;
    rejected(`${h}.${c}.${bytes.toString("base64url")}`);
    rejected(`${h}.${encode({ ...claims(), jti: "changed" })}.${s}`);
  });

  it("rejects a wrong or missing kid and a different public key with the same kid", () => {
    rejected(signed({ ...header(), kid: "unknown" }));
    rejected(signed({ alg: "EdDSA", typ: "JWT" }));
    rejected(signed({ ...header(), kid: "" }));
    const wrong = { ...generateKeyPairSync("ed25519"), kid: key.kid };
    rejected(signed(), BODY, { keys: [publicJwk(wrong)] });
  });

  it("rejects none and HS256 algorithms even with a valid Ed25519 signature", () => {
    for (const alg of ["none", "HS256", "RS256", "eddsa", null]) rejected(signed({ ...header(), alg }));
  });

  it("rejects unsupported critical headers and non-JWT types", () => {
    for (const h of [{ ...header(), crit: ["unknown"] }, { ...header(), b64: false },
      { ...header(), typ: "JOSE" }, { alg: "EdDSA", kid: key.kid }]) rejected(signed(h));
  });

  it("rejects expired tokens beyond skew and accepts the last second before expiry plus skew", () => {
    const jwt = signed();
    expect(verifyPushRequest(jwt, BODY, jwks(), (IAT + 359) * 1000)).toEqual({ ok: true });
    rejected(jwt, BODY, jwks(), (IAT + 360) * 1000);
    rejected(jwt, BODY, jwks(), (IAT + 361) * 1000);
  });

  it("rejects future iat beyond sixty seconds and accepts the exact skew boundary", () => {
    expect(verifyPushRequest(signed(), BODY, jwks(), (IAT - 60) * 1000)).toEqual({ ok: true });
    rejected(signed(), BODY, jwks(), (IAT - 61) * 1000);
  });

  it("rejects missing or invalid timestamp claims and lifetimes exceeding five minutes", () => {
    for (const c of [{ ...claims(), iat: undefined }, { ...claims(), exp: undefined },
      { ...claims(), iat: String(IAT) }, { ...claims(), exp: null }, { ...claims(), iat: IAT + 0.5 },
      { ...claims(), exp: IAT }, { ...claims(), exp: IAT - 1 }, { ...claims(), exp: IAT + 301 }]) rejected(signed(header(), c));
    for (const clock of [NaN, Infinity, -Infinity]) rejected(signed(), BODY, jwks(), clock);
  });

  it("rejects missing or invalid body digests and unique identifiers", () => {
    for (const c of [{ ...claims(), request_body_sha256: undefined }, { ...claims(), request_body_sha256: "00" },
      { ...claims(), request_body_sha256: "0".repeat(64) }, { ...claims(), jti: undefined },
      { ...claims(), jti: "" }, { ...claims(), jti: 123 }]) rejected(signed(header(), c));
  });

  it("rejects malformed segments and noncanonical base64url without throwing", () => {
    const [h, c, s] = signed().split(".") as [string, string, string];
    for (const jwt of ["", "a", "a.b", "a.b.c.d", ".a.b", "a..b", "a.b.", "!.!.!",
      `${h}=.${c}.${s}`, `${h}.${c}.${s}=`, `${h}.${c}.a`, `${encode("not an object")}.${c}.${s}`,
      `${Buffer.from("{").toString("base64url")}.${c}.${s}`, `${h}.${encode(null)}.${s}`]) rejected(jwt);
    for (const hValue of [null, [], "header", 5]) rejected(signed(hValue));
    for (const cValue of [null, [], "claims", 5]) rejected(signed(header(), cValue));
    for (const value of [null, undefined, 42, {}]) rejected(value as unknown as string);
  });

  it("rejects malformed JWKS shapes and inherited keys or key properties", () => {
    expect(verifyPushRequest(signed(), BODY, undefined, NOW).ok).toBe(false);
    for (const keys of [null, [], "keys", {}, { keys: {} }, { keys: [] },
      { keys: [null, 1, {}] }, Object.create({ keys: [publicJwk(key)] }),
      { keys: [Object.create(publicJwk(key))] }, { keys: [{ ...publicJwk(key), x: "!" }] },
      { keys: [{ ...publicJwk(key), kty: "RSA" }] }, { keys: [{ ...publicJwk(key), crv: "X25519" }] },
      { keys: [{ ...publicJwk(key), alg: "HS256" }] }, { keys: [{ ...publicJwk(key), use: "enc" }] },
      { keys: [{ ...publicJwk(key), key_ops: ["sign"] }] }]) rejected(signed(), BODY, keys);
    const throwing = Object.defineProperty({}, "keys", { get() { throw new Error("synthetic getter"); } });
    rejected(signed(), BODY, throwing);
  });

  it("rejects duplicate matching kid entries as ambiguous", () => {
    const jwk = publicJwk(key);
    rejected(signed(), BODY, { keys: [jwk, { ...jwk }] });
  });

  it("rejects canonical base64url public keys with the wrong decoded length", () => {
    for (const length of [31, 33]) {
      const x = Buffer.alloc(length, 1).toString("base64url");
      expect(Buffer.from(x, "base64url").toString("base64url")).toBe(x);
      rejected(signed(), BODY, { keys: [{ ...publicJwk(key), x }] });
    }
  });

  it("rejects invalid UTF-8 in an independently signed JWT header", () => {
    const bytes = Buffer.concat([Buffer.from(JSON.stringify(header()).slice(0, -1) + ',"extra":"'),
      Buffer.from([0xff]), Buffer.from('"}')]);
    const input = `${bytes.toString("base64url")}.${encode(claims())}`;
    rejected(`${input}.${sign(null, Buffer.from(input, "ascii"), key.privateKey).toString("base64url")}`);
  });

  it("rejects invalid UTF-8 in an independently signed JWT payload", () => {
    const bytes = Buffer.concat([Buffer.from(JSON.stringify(claims()).slice(0, -1) + ',"extra":"'),
      Buffer.from([0xff]), Buffer.from('"}')]);
    const input = `${encode(header())}.${bytes.toString("base64url")}`;
    rejected(`${input}.${sign(null, Buffer.from(input, "ascii"), key.privateKey).toString("base64url")}`);
  });

  it("rejects key_ops containing non-string entries even with own verify", () => {
    rejected(signed(), BODY, { keys: [{ ...publicJwk(key), key_ops: ["verify", 123] }] });
  });

  it("rejects duplicate key_ops entries even with own verify", () => {
    for (const key_ops of [["verify", "verify"], ["verify", "sign", "sign"]]) {
      rejected(signed(), BODY, { keys: [{ ...publicJwk(key), key_ops }] });
    }
  });

  it("rejects inherited key_ops indices on a per-array prototype", () => {
    const key_ops = new Array<string>(1);
    Object.setPrototypeOf(key_ops, Object.assign(Object.create(Array.prototype), { 0: "verify" }));
    expect(Object.hasOwn(key_ops, "0")).toBe(false);
    rejected(signed(), BODY, { keys: [{ ...publicJwk(key), key_ops }] });
    // Every index must be own, even when an own verify entry already exists.
    key_ops[1] = "verify";
    rejected(signed(), BODY, { keys: [{ ...publicJwk(key), key_ops }] });
    // An unfilled hole must also be refused, without changing any global prototype.
    rejected(signed(), BODY, { keys: [{ ...publicJwk(key), key_ops: ["verify", ,] }] });
    expect(verifyPushRequest(signed(), BODY, { keys: [{ ...publicJwk(key), key_ops: ["verify"] }] }, NOW)).toEqual({ ok: true });
  });

  it("selects a matching public key among unrelated keys and permits minimal public JWKs", () => {
    const other = { ...generateKeyPairSync("ed25519"), kid: "other" };
    expect(verifyPushRequest(signed(), BODY, { keys: [null, publicJwk(other), publicJwk(key)] }, NOW)).toEqual({ ok: true });
    const minimal = { kty: "OKP", crv: "Ed25519", x: publicJwk(key).x, kid: key.kid };
    expect(verifyPushRequest(signed(), BODY, { keys: [minimal] }, NOW)).toEqual({ ok: true });
  });

  it("rejects invalid signing clocks or non-Ed25519 signing keys", () => {
    for (const clock of [NaN, Infinity, -Infinity]) expect(() => signPushRequest(BODY, clock, key)).toThrow();
    expect(() => signPushRequest(BODY, NOW, { ...key, kid: "" })).toThrow();
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect(() => signPushRequest(BODY, NOW, { privateKey: ec.privateKey, kid: "ec" })).toThrow();
  });
});
