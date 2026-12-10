import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
type SigningKey = { privateKey: KeyObject; kid: string };
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (): never => { throw new TypeError("Invalid card JSON or signing input"); };
/** RFC 8785: ECMAScript primitive serialization and raw UTF-16 property ordering. */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  const visit = (value: unknown): string => {
    if (typeof value === "string") {
      if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)) fail();
      return JSON.stringify(value);
    }
    if (value === null || typeof value === "boolean") return JSON.stringify(value);
    if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : fail();
    if (typeof value !== "object" || !value || ancestors.has(value)) return fail();
    const proto: unknown = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return fail();
    ancestors.add(value);
    try {
      if (Array.isArray(value)) return `[${Array.from(value, visit).join(",")}]`;
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record).sort().map((key) => `${visit(key)}:${visit(record[key])}`).join(",")}}`;
    } finally { ancestors.delete(value); }
  };
  return visit(value);
}
/** base must already be public metadata; extra is an authorized, complete skills/description override. */
export function extendedCard(base: Record<string, unknown>, extra: { skills?: unknown[]; description?: string }): Record<string, unknown> {
  const { signatures: _signatures, ...card } = base; // Changed content cannot retain the public card's signature.
  if (extra.description !== undefined) {
    if (typeof extra.description !== "string") fail();
    card.description = extra.description;
  }
  if (extra.skills !== undefined) {
    if (!Array.isArray(extra.skills)) fail();
    card.skills = extra.skills.map((skill) => {
      if (!object(skill)) return fail();
      const safe: Record<string, unknown> = {};
      for (const field of ["id", "name", "description"]) {
        if (typeof skill[field] !== "string") fail();
        safe[field] = skill[field];
      }
      for (const field of ["tags", "examples", "inputModes", "outputModes"]) {
        const value = skill[field];
        if (value === undefined) continue;
        if (!Array.isArray(value) || !Array.from(value).every((item) => typeof item === "string")) return fail();
        safe[field] = [...value];
      }
      return safe; // Never spread runtime credentials, source paths or arbitrary skill metadata.
    });
  }
  return card;
}
let processKey: Readonly<SigningKey> | undefined;
export function cardSigningKey(): Readonly<SigningKey> {
  if (!processKey) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const digest = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
    processKey = Object.freeze({ privateKey, kid: `omega-${digest.slice(0, 16)}` });
  }
  return processKey;
}
export function publicJwk(key: SigningKey) {
  return { ...createPublicKey(key.privateKey).export({ format: "jwk" }), kid: key.kid, alg: "EdDSA", use: "sig" };
}
// A2A §8.4.1 / specification/a2a.proto: only listed implicit defaults are omitted.
// REQUIRED/optional fields retain explicit values; message presence and opaque Struct/map values survive.
const presence: Record<string, [string, Record<string, string>]> = {
  card: ["securitySchemes securityRequirements", { capabilities: "capabilities", supportedInterfaces: "interface", skills: "skill", securitySchemes: "securityMap", securityRequirements: "requirement" }],
  capabilities: ["extensions", { extensions: "extension" }], interface: ["tenant", {}],
  extension: ["uri description required", {}], skill: ["examples inputModes outputModes securityRequirements", { securityRequirements: "requirement" }],
  requirement: ["schemes", { schemes: "scopeMap" }], scopeMap: ["", { "*": "stringList" }], stringList: ["list", {}],
  securityMap: ["", { "*": "security" }],
  security: ["", { apiKeySecurityScheme: "api", httpAuthSecurityScheme: "http", oauth2SecurityScheme: "oauth", openIdConnectSecurityScheme: "oidc", mtlsSecurityScheme: "mtls" }],
  api: ["description", {}], http: ["description bearerFormat", {}], oidc: ["description", {}], mtls: ["description", {}],
  oauth: ["description oauth2MetadataUrl", { flows: "flows" }],
  flows: ["", { authorizationCode: "code", clientCredentials: "token", deviceCode: "token", implicit: "implicit", password: "password" }],
  code: ["refreshUrl pkceRequired", {}], token: ["refreshUrl", {}],
  implicit: ["authorizationUrl refreshUrl scopes", {}], password: ["tokenUrl refreshUrl scopes", {}]
};
function normalize(value: unknown, type: string): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item, type));
  if (!object(value) || !Object.hasOwn(presence, type)) return value;
  const [defaults, children] = presence[type]!;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    const empty = item === "" || item === false || item === 0 || (Array.isArray(item) ? item.length === 0 : object(item) && Object.keys(item).length === 0);
    if (defaults && defaults.split(" ").includes(key) && empty) return [];
    return [[key, normalize(item, Object.hasOwn(children, key) ? children[key]! : children["*"] ?? "")]];
  }));
}
const payload = (card: Record<string, unknown>) => {
  const { signatures: _signatures, ...body } = card;
  canonicalJson(body); // Validate JSON before omission so malformed values cannot disappear.
  return Buffer.from(canonicalJson(normalize(body, "card")), "utf8").toString("base64url");
};
/** Presence normalization precedes JCS; signatures are detached, not embedded payloads. */
export function signCard(card: Record<string, unknown>, key: SigningKey) {
  if (key.privateKey.type !== "private" || key.privateKey.asymmetricKeyType !== "ed25519" || !key.kid) fail();
  const protectedHeader = Buffer.from(canonicalJson({ alg: "EdDSA", typ: "JOSE", kid: key.kid })).toString("base64url");
  const signature = sign(null, Buffer.from(`${protectedHeader}.${payload(card)}`, "ascii"), key.privateKey).toString("base64url");
  return { ...card, signatures: [{ protected: protectedHeader, signature }] };
}
const decode = (value: unknown): Buffer => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return fail();
  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value ? bytes : fail();
};
/** publicKey is trusted out of band: never resolve untrusted kid/jku URLs here. */
export function verifyCard(card: Record<string, unknown>, publicKey: KeyObject): boolean {
  try {
    if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" || !Array.isArray(card.signatures)) return false;
    const encoded = payload(card);
    return card.signatures.some((item: unknown) => {
      try {
        if (!object(item)) return false;
        const header: unknown = JSON.parse(decode(item.protected).toString("utf8"));
        if (!object(header) || header.alg !== "EdDSA" || typeof header.kid !== "string" || !header.kid ||
          (header.typ !== undefined && header.typ !== "JOSE") || "crit" in header || "b64" in header) return false;
        if (item.header !== undefined && (!object(item.header) || Object.keys(item.header).some((key) =>
          Object.hasOwn(header, key) || key === "crit" || key === "b64"))) return false;
        const signature = decode(item.signature);
        return signature.length === 64 && verify(null, Buffer.from(`${String(item.protected)}.${encoded}`, "ascii"), publicKey, signature);
      } catch { return false; }
    });
  } catch { return false; }
}

/** A2A 1.0 §4.4.4 AgentExtension, as configured for this agent and listed in card capabilities.extensions (§4.4.3). */
export interface A2aExtension { readonly uri: string; readonly description?: string; readonly required?: boolean; readonly params?: Record<string, unknown> }
const extensionUriOk = (uri: unknown): uri is string => typeof uri === "string" && /^[A-Za-z][A-Za-z0-9+.-]*:[^\s\x00-\x1f\x7f]+$/.test(uri) &&
  !/%(?![0-9A-Fa-f]{2})/.test(uri) && URL.canParse(uri);
const extensionsShape = "A2A extensions must be a JSON array of {uri, description?, required?, params?}.";
/** Operator configuration (option or OMEGA_A2A_EXTENSIONS JSON): validated once at startup; malformed input throws, never falls back to none. */
export function parseA2aExtensions(value: unknown): readonly A2aExtension[] {
  let list = value;
  if (typeof list === "string") {
    if (!list.trim()) return [];
    try { list = JSON.parse(list); } catch { throw new Error(extensionsShape); }
  }
  if (list === undefined) return [];
  const seen = new Set<string>();
  if (!Array.isArray(list)) throw new Error(extensionsShape);
  return list.map((item: unknown): A2aExtension => {
    if (!object(item) || !extensionUriOk(item.uri) || seen.has(item.uri) ||
      (item.description !== undefined && typeof item.description !== "string") ||
      (item.required !== undefined && typeof item.required !== "boolean") ||
      (item.params !== undefined && !object(item.params))) throw new Error(extensionsShape);
    seen.add(item.uri);
    return { uri: item.uri, ...(item.description === undefined ? {} : { description: item.description }),
      ...(item.required === undefined ? {} : { required: item.required }),
      ...(item.params === undefined ? {} : { params: item.params }) };
  });
}
/** §3.2.6/§4.6.1: the URIs a request declares, from A2A-Extensions (comma-separated, §9.2/§11.2; legacy X-A2A-Extensions too) and message.extensions (§4.1.4). */
export function requestedExtensions(header: string | string[] | undefined, legacy: string | string[] | undefined, message: unknown): string[] {
  const out = new Set<string>();
  for (const raw of [header, legacy]) {
    for (const part of (Array.isArray(raw) ? raw.join(",") : raw ?? "").split(",")) if (part.trim()) out.add(part.trim());
  }
  if (object(message) && Array.isArray(message.extensions)) for (const uri of message.extensions) if (typeof uri === "string") out.add(uri);
  return [...out];
}
