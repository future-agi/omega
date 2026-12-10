import { createHash, createPublicKey, randomUUID, sign, verify } from "node:crypto";
import { cardSigningKey, publicJwk } from "./a2a-card.js";

export const PUSH_SIGNATURE_HEADER = "X-A2A-Notification-Signature";
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: unknown, name: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, name)
  ? (value as Record<string, unknown>)[name] : undefined;
const hash = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");
const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const decode = (value: string): Buffer => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new TypeError("Invalid base64url");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new TypeError("Noncanonical base64url");
  return bytes;
};

/** Sign the exact wire body, not a parsed or reserialized representation. */
export function signPushRequest(body: string, nowMs: number, key = cardSigningKey()): string {
  const iat = Math.floor(nowMs / 1000);
  if (typeof body !== "string" || !Number.isFinite(nowMs) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(iat + 300) ||
    key.privateKey.type !== "private" || key.privateKey.asymmetricKeyType !== "ed25519" || typeof key.kid !== "string" || !key.kid) {
    throw new TypeError("Invalid push signing input");
  }
  const h = encode({ alg: "EdDSA", typ: "JWT", kid: key.kid });
  const c = encode({ iat, exp: iat + 300, jti: randomUUID(), request_body_sha256: hash(body) });
  const input = `${h}.${c}`;
  return `${input}.${sign(null, Buffer.from(input, "ascii"), key.privateKey).toString("base64url")}`;
}

export function pushJwks(key = cardSigningKey()): { keys: object[] } {
  return { keys: [publicJwk(key)] };
}

type Verification = { ok: true } | { ok: false; reason: string };
const fail = (reason: string): Verification => ({ ok: false, reason });
/** jwks must come from a trusted agent endpoint/store. No URLs from the JWT are fetched.
 * Stateless: receivers must additionally retain jti values to enforce single-use delivery. */
export function verifyPushRequest(jwt: string, body: string, jwks: unknown, nowMs: number): Verification {
  try {
    if (typeof jwt !== "string" || typeof body !== "string" || !Number.isFinite(nowMs)) return fail("Invalid input");
    const parts = jwt.split(".");
    if (parts.length !== 3) return fail("Invalid compact JWS");
    const [h, c, s] = parts as [string, string, string];
    const json = (segment: string): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decode(segment)));
    const header = json(h), claims = json(c), signature = decode(s);
    if (!object(header) || !object(claims)) return fail("Invalid JWT JSON");
    const kid = own(header, "kid");
    if (own(header, "alg") !== "EdDSA" || own(header, "typ") !== "JWT" || typeof kid !== "string" || !kid ||
      Object.hasOwn(header, "crit") || Object.hasOwn(header, "b64")) return fail("Unsupported JWT header");
    const keys = own(jwks, "keys");
    if (!object(jwks) || !Array.isArray(keys)) return fail("Invalid JWKS");
    const matches: unknown[] = [];
    for (let i = 0; i < keys.length; i++) {
      const entry = own(keys, String(i));
      if (object(entry) && own(entry, "kid") === kid) matches.push(entry);
    }
    if (matches.length !== 1) return fail("Unknown or ambiguous key id");
    const jwk = matches[0], x = own(jwk, "x"), alg = own(jwk, "alg"), use = own(jwk, "use"), ops = own(jwk, "key_ops");
    if (own(jwk, "kty") !== "OKP" || own(jwk, "crv") !== "Ed25519" || typeof x !== "string" || decode(x).length !== 32 ||
      (alg !== undefined && alg !== "EdDSA") || (use !== undefined && use !== "sig")) return fail("Invalid verification key");
    if (ops !== undefined) {
      if (!Array.isArray(ops)) return fail("Invalid verification key");
      const seen = new Set<string>();
      for (let i = 0; i < ops.length; i++) {
        if (!Object.hasOwn(ops, i)) return fail("Invalid verification key");
        const op: unknown = ops[i];
        if (typeof op !== "string" || seen.has(op)) return fail("Invalid verification key");
        seen.add(op);
      }
      if (!seen.has("verify")) return fail("Invalid verification key");
    }
    // Project only validated public material; never pass arbitrary JWK fields to crypto.
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
    if (signature.length !== 64 || !verify(null, Buffer.from(`${h}.${c}`, "ascii"), publicKey, signature)) return fail("Invalid signature");
    const iat = own(claims, "iat"), exp = own(claims, "exp"), jti = own(claims, "jti"), digest = own(claims, "request_body_sha256");
    if (typeof iat !== "number" || typeof exp !== "number" || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
      exp <= iat || exp - iat > 300 || typeof jti !== "string" || !jti || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
      return fail("Invalid JWT claims");
    }
    const now = nowMs / 1000;
    if (iat > now + 60 || now >= exp + 60) return fail("JWT outside validity window");
    if (digest !== hash(body)) return fail("Body digest mismatch");
    return { ok: true };
  } catch { return fail("Malformed push signature"); }
}
