import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson, cardSigningKey, extendedCard, publicJwk, signCard, verifyCard } from "./a2a-card.js";

const base = () => ({
  name: "Example agent", description: "Public description", version: "1.0",
  capabilities: { streaming: true, extendedAgentCard: true },
  supportedInterfaces: [{ url: "https://example.invalid/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
  skills: [{ id: "public", name: "Public", description: "Public skill", tags: ["public"] }]
});
const independentKey = () => ({ ...generateKeyPairSync("ed25519"), kid: "independent-test-key" });

// Authored before a2a-card.ts. RED execution belongs on the cloud runner, not this host.
describe("canonicalJson RFC 8785", () => {
  it("sorts object keys recursively without reordering arrays", () => {
    expect(canonicalJson({ z: [{ b: 2, a: 1 }, 3, 1], a: { z: false, a: null } }))
      .toBe('{"a":{"a":null,"z":false},"z":[{"a":1,"b":2},3,1]}');
    expect(canonicalJson({ "2": 2, "10": 10, "1": 1 })).toBe('{"1":1,"10":10,"2":2}');
  });

  it("uses ECMAScript shortest number forms including negative zero", () => {
    expect(canonicalJson([333333333.33333329, 1e30, 4.50, 2e-3, 1e-27, -0, 1e-6, 1e-7]))
      .toBe('[333333333.3333333,1e+30,4.5,0.002,1e-27,0,0.000001,1e-7]');
  });

  it("uses JSON escapes and preserves Unicode without normalization", () => {
    expect(canonicalJson("\u000f\b\t\n\f\r\"\\/€😀"))
      .toBe('"\\u000f\\b\\t\\n\\f\\r\\"\\\\/€😀"');
    expect(canonicalJson(JSON.parse('"\\u0061\\u20ac"'))).toBe('"a€"');
    expect(canonicalJson(["é", "e\u0301"])).toBe('["é","é"]');
  });

  it("sorts raw property names by UTF-16 code units, not locale or UTF-8", () => {
    const value = { "€": 1, "\r": 2, "דּ": 3, "1": 4, "😀": 5, "\u0080": 6, "ö": 7 };
    expect(canonicalJson(value)).toBe('{"\\r":2,"1":4,"\u0080":6,"ö":7,"€":1,"😀":5,"דּ":3}');
  });

  it("rejects lone Unicode surrogates in both values and keys", () => {
    for (const value of ["\ud800", "\udc00", "x\ud800x", { "\udfff": 1 }]) {
      expect(() => canonicalJson(value)).toThrow();
    }
  });

  it("rejects non-JSON values rather than silently changing signed content", () => {
    for (const value of [NaN, Infinity, -Infinity, undefined, 1n, Symbol("x"), () => 1,
      { missing: undefined }, [undefined], new Array(1), new Date(0), new Map()]) {
      expect(() => canonicalJson(value)).toThrow();
    }
  });

  it("rejects cycles but permits repeated noncyclic objects", () => {
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow();
    const shared = { x: 1 };
    expect(canonicalJson([shared, shared])).toBe('[{"x":1},{"x":1}]');
  });

  it("handles null-prototype JSON objects and __proto__ as ordinary keys", () => {
    expect(canonicalJson(JSON.parse('{"z":0,"__proto__":{"a":1}}')))
      .toBe('{"__proto__":{"a":1},"z":0}');
    const value: Record<string, unknown> = Object.create(null);
    value.b = true; value.a = null;
    expect(canonicalJson(value)).toBe('{"a":null,"b":true}');
  });
});

describe("Agent Card detached Ed25519 JWS", () => {
  it("signs and verifies a card without changing the original", () => {
    const card = base(), key = independentKey(), signed = signCard(card, key);
    expect(verifyCard(signed, key.publicKey)).toBe(true);
    expect(signed).toEqual({ ...card, signatures: expect.any(Array) });
    expect(card).not.toHaveProperty("signatures");
  });

  it("matches an independently constructed RFC 7515 signing input", () => {
    const key = independentKey(), card = { z: 1, a: "é" };
    const signed = signCard(card, key), item = signed.signatures[0]!;
    expect(JSON.parse(Buffer.from(item.protected, "base64url").toString("utf8")))
      .toEqual({ alg: "EdDSA", kid: key.kid, typ: "JOSE" });
    const payload = Buffer.from('{"a":"é","z":1}').toString("base64url");
    const input = Buffer.from(`${item.protected}.${payload}`, "ascii");
    expect(verify(null, input, key.publicKey, Buffer.from(item.signature, "base64url"))).toBe(true);
    expect(item.signature).toBe(sign(null, input, key.privateKey).toString("base64url"));
    expect(item).not.toHaveProperty("payload");
  });

  it("rejects changed content, changed protected headers and the wrong key", () => {
    const key = independentKey(), signed = signCard(base(), key), item = signed.signatures[0]!;
    expect(verifyCard({ ...signed, description: "Changed" }, key.publicKey)).toBe(false);
    expect(verifyCard(signed, independentKey().publicKey)).toBe(false);
    const protectedHeader = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: "changed", typ: "JOSE" })).toString("base64url");
    expect(verifyCard({ ...signed, signatures: [{ ...item, protected: protectedHeader }] }, key.publicKey)).toBe(false);
  });

  it("excludes only the top-level signatures field and replaces stale signatures", () => {
    const key = independentKey(), card = { ...base(), metadata: { signatures: "ordinary payload" } };
    const signed = signCard(card, key);
    expect(signCard({ ...card, signatures: [{ protected: "old", signature: "old" }] }, key)).toEqual(signed);
    expect(verifyCard({ ...signed, signatures: [null, ...signed.signatures] }, key.publicKey)).toBe(true);
    expect(verifyCard({ ...signed, metadata: { signatures: "changed" } }, key.publicKey)).toBe(false);
    expect(verifyCard({ ...card, signatures: [] }, key.publicKey)).toBe(false);
  });

  it("verifies after harmless key reordering and JSON round-trip", () => {
    const key = independentKey(), signed = signCard(base(), key);
    const reordered = Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(signed))).reverse());
    expect(verifyCard(reordered, key.publicKey)).toBe(true);
  });

  it("fails closed on malformed signatures and unsupported protected extensions", () => {
    const key = independentKey(), card = base(), signed = signCard(card, key);
    for (const signatures of [undefined, {}, [], [null], [{}], [{ protected: "!", signature: "!" }]]) {
      expect(verifyCard({ ...card, signatures }, key.publicKey)).toBe(false);
    }
    for (const header of [
      { alg: "none", kid: key.kid, typ: "JOSE" },
      { alg: "EdDSA", kid: key.kid, typ: "JOSE", crit: ["unknown"], unknown: true },
      { alg: "EdDSA", kid: key.kid, typ: "JOSE", b64: false },
      { alg: "EdDSA", typ: "JOSE" }
    ]) {
      const protectedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
      const input = `${protectedHeader}.${Buffer.from(canonicalJson(card)).toString("base64url")}`;
      const signature = sign(null, Buffer.from(input), key.privateKey).toString("base64url");
      expect(verifyCard({ ...card, signatures: [{ protected: protectedHeader, signature }] }, key.publicKey)).toBe(false);
    }
    const item = signed.signatures[0]!;
    expect(verifyCard({ ...card, signatures: [{ ...item, signature: `${item.signature}=` }] }, key.publicKey)).toBe(false);
    expect(verifyCard({ ...card, signatures: [{ ...item, header: { alg: "none" } }] }, key.publicKey)).toBe(false);
  });

  it("uses one process key and exports only its public JWK", () => {
    const key = cardSigningKey(), jwk = publicJwk(key);
    expect(cardSigningKey()).toBe(key);
    const publicKey = createPublicKey(key.privateKey);
    const fingerprint = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
    expect(key.kid).toBe(`omega-${fingerprint}`);
    expect(jwk).toMatchObject({ kty: "OKP", crv: "Ed25519", kid: key.kid, alg: "EdDSA", use: "sig" });
    expect(jwk).not.toHaveProperty("d");
    expect(verifyCard(signCard(base(), key), createPublicKey({ key: jwk, format: "jwk" }))).toBe(true);
  });

  it("rejects a signing key with the wrong algorithm or an empty key id", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect(() => signCard(base(), { privateKey: ec.privateKey, kid: "ec" })).toThrow();
    expect(() => signCard(base(), { privateKey: independentKey().privateKey, kid: "" })).toThrow();
  });
});

describe("authenticated extended card projection", () => {
  it("overrides the authorized description and skills while preserving public metadata", () => {
    const card = base();
    const skills = [{ id: "extended", name: "Extended", description: "Authorized skill", tags: ["extended"], examples: ["Hello"] }];
    const result = extendedCard(card, { description: "Authorized description", skills });
    expect(result).toEqual({ ...card, description: "Authorized description", skills });
    expect(card.description).toBe("Public description");
    expect(card.skills[0]!.id).toBe("public");
  });

  it("does not spread credentials or internal data from extra or skill objects", () => {
    const extra = {
      description: "Authorized description", token: "synthetic-only", privateKey: "synthetic-only",
      skills: [{ id: "extended", name: "Extended", description: "Safe", tags: ["safe"],
        token: "synthetic-only", source: { privateKey: "synthetic-only" }, metadata: { secret: "synthetic-only" } }]
    };
    const result = extendedCard(base(), extra);
    expect(result).toEqual({ ...base(), description: extra.description,
      skills: [{ id: "extended", name: "Extended", description: "Safe", tags: ["safe"] }] });
    expect(JSON.stringify(result)).not.toContain("synthetic-only");
  });

  it("leaves absent overrides alone, accepts an empty description and strips stale signatures", () => {
    const card = base(), signed = signCard(card, independentKey());
    expect(extendedCard(card, {})).toEqual(card);
    expect(extendedCard(signed, { description: "" })).toEqual({ ...card, description: "" });
    const key = independentKey();
    expect(verifyCard(signCard(extendedCard(signed, { description: "Extended" }), key), key.publicKey)).toBe(true);
  });

  it("rejects malformed skill projections rather than forwarding arbitrary nested objects", () => {
    for (const skills of [[null], ["skill"], [{}], [{ id: "x", name: "X", description: "Safe", tags: [{ token: "synthetic-only" }] }]]) {
      expect(() => extendedCard(base(), { skills })).toThrow();
    }
  });
});

// A2A §§8.4.1–8.4.3: these expected payloads are independent of production normalization.
describe("A2A field-presence normalization before JCS", () => {
  const assertPayload = (card: Record<string, unknown>, expected: Record<string, unknown> | string) => {
    const key = independentKey(), signed = signCard(card, key), item = signed.signatures[0]!;
    const json = typeof expected === "string" ? expected : canonicalJson(expected);
    const input = Buffer.from(`${item.protected}.${Buffer.from(json).toString("base64url")}`, "ascii");
    expect(item.signature).toBe(sign(null, input, key.privateKey).toString("base64url"));
    expect(verify(null, input, key.publicKey, Buffer.from(item.signature, "base64url"))).toBe(true);
    expect(verifyCard(signed, key.publicKey)).toBe(true);
    const reconstructed = typeof expected === "string" ? JSON.parse(expected) : expected;
    expect(verifyCard({ ...reconstructed, signatures: signed.signatures }, key.publicKey)).toBe(true);
  };

  it("matches the exact section 8.4.1 worked example canonical payload", () => {
    const card = {
      name: "Example Agent", description: "An example agent that echoes messages.",
      supportedInterfaces: [{ url: "https://example.com/a2a/v1", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      version: "1.0.0", capabilities: { streaming: false, pushNotifications: false, extensions: [] },
      defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
      skills: [{ id: "echo", name: "Echo", description: "Echoes the input.", tags: ["echo"] }]
    };
    assertPayload(card, '{"capabilities":{"pushNotifications":false,"streaming":false},"defaultInputModes":["text/plain"],"defaultOutputModes":["text/plain"],"description":"An example agent that echoes messages.","name":"Example Agent","skills":[{"description":"Echoes the input.","id":"echo","name":"Echo","tags":["echo"]}],"supportedInterfaces":[{"protocolBinding":"JSONRPC","protocolVersion":"1.0","url":"https://example.com/a2a/v1"}],"version":"1.0.0"}');
  });

  it("does not invent absent optional fields and preserves explicitly set optional defaults", () => {
    const key = independentKey(), absent = { ...base(), capabilities: {} };
    assertPayload(absent, absent);
    for (const field of ["streaming", "pushNotifications", "extendedAgentCard"]) {
      const present = { ...absent, capabilities: { [field]: false } };
      assertPayload(present, present);
      expect(signCard(present, key).signatures).not.toEqual(signCard(absent, key).signatures);
      expect(verifyCard({ ...signCard(present, key), capabilities: {} }, key.publicKey)).toBe(false);
    }
    for (const field of ["documentationUrl", "iconUrl"]) {
      const present = { ...absent, [field]: "" };
      assertPayload(present, present);
      expect(signCard(present, key).signatures).not.toEqual(signCard(absent, key).signatures);
    }
  });

  it("retains required default-valued strings, arrays and objects, including nested fields", () => {
    // Presence canonicalization, not schema validation: even default-valued required fields remain signed.
    const card = { name: "", description: "", version: "", capabilities: {},
      defaultInputModes: [], defaultOutputModes: [], skills: [], supportedInterfaces: [] };
    assertPayload(card, card);
    const nested = { ...card, provider: { url: "", organization: "" },
      supportedInterfaces: [{ url: "", protocolBinding: "", protocolVersion: "" }],
      skills: [{ id: "", name: "", description: "", tags: [] }] };
    assertPayload(nested, nested);
  });

  it("makes omitted and default-valued repeated/map fields produce identical signing inputs", () => {
    const key = independentKey(), omitted = base();
    const defaults = { ...omitted, securitySchemes: {}, securityRequirements: [],
      capabilities: { ...omitted.capabilities, extensions: [] },
      skills: omitted.skills.map((skill) => ({ ...skill, examples: [], inputModes: [], outputModes: [], securityRequirements: [] })) };
    assertPayload(defaults, omitted);
    expect(signCard(defaults, key).signatures).toEqual(signCard(omitted, key).signatures);
    expect(verifyCard({ ...defaults, signatures: signCard(omitted, key).signatures }, key.publicKey)).toBe(true);
    expect(canonicalJson(defaults)).not.toBe(canonicalJson(omitted)); // Generic JCS remains unchanged.
  });

  it("removes implicit scalar defaults by message type without stripping arbitrary extension data", () => {
    const card = { ...base(), supportedInterfaces: [{ ...base().supportedInterfaces[0]!, tenant: "" }],
      capabilities: { extensions: [{ uri: "", description: "", required: false, params: {} },
        { uri: "urn:example:extension", description: "Configured", required: true,
          params: { streaming: false, description: "", extensions: [], securitySchemes: {}, zero: 0, nil: null } }] },
      metadata: { signatures: [], description: "", required: false, params: {} } };
    const expected = { ...card, supportedInterfaces: base().supportedInterfaces,
      capabilities: { extensions: [{ params: {} }, card.capabilities.extensions[1]] } };
    assertPayload(card, expected);
    const key = independentKey(), signed = signCard(card, key);
    expect(verifyCard({ ...signed, metadata: {} }, key.publicKey)).toBe(false);
  });

  it("preserves present message objects and map entries after their children become empty", () => {
    const card = { ...base(), provider: {}, securityRequirements: [{ schemes: {} }, { schemes: { bearer: { list: [] } } }],
      securitySchemes: { tls: { mtlsSecurityScheme: { description: "" } }, empty: {} } };
    assertPayload(card, { ...card, securityRequirements: [{}, { schemes: { bearer: {} } }],
      securitySchemes: { tls: { mtlsSecurityScheme: {} }, empty: {} } });
  });

  it("normalizes security variants but retains required fields and non-default content", () => {
    const card = { ...base(), securitySchemes: {
      api: { apiKeySecurityScheme: { description: "", location: "", name: "" } },
      http: { httpAuthSecurityScheme: { description: "", scheme: "", bearerFormat: "" } },
      oidc: { openIdConnectSecurityScheme: { description: "", openIdConnectUrl: "" } },
      oauth: { oauth2SecurityScheme: { description: "", oauth2MetadataUrl: "", flows: {} } },
      configured: { httpAuthSecurityScheme: { description: "Public", scheme: "bearer", bearerFormat: "JWT" } }
    } };
    assertPayload(card, { ...card, securitySchemes: {
      api: { apiKeySecurityScheme: { location: "", name: "" } }, http: { httpAuthSecurityScheme: { scheme: "" } },
      oidc: { openIdConnectSecurityScheme: { openIdConnectUrl: "" } }, oauth: { oauth2SecurityScheme: { flows: {} } },
      configured: card.securitySchemes.configured
    } });
  });

  it("uses each OAuth flow's required/default rules, preserving scope map values", () => {
    const cases = [
      ["authorizationCode", { authorizationUrl: "", tokenUrl: "", refreshUrl: "", scopes: {}, pkceRequired: false },
        { authorizationUrl: "", tokenUrl: "", scopes: {} }],
      ["clientCredentials", { tokenUrl: "", refreshUrl: "", scopes: {} }, { tokenUrl: "", scopes: {} }],
      ["deviceCode", { deviceAuthorizationUrl: "", tokenUrl: "", refreshUrl: "", scopes: {} },
        { deviceAuthorizationUrl: "", tokenUrl: "", scopes: {} }],
      ["implicit", { authorizationUrl: "", refreshUrl: "", scopes: {} }, {}],
      ["password", { tokenUrl: "", refreshUrl: "", scopes: {} }, {}],
      ["authorizationCode", { authorizationUrl: "a", tokenUrl: "t", refreshUrl: "r", scopes: { read: "" }, pkceRequired: true },
        { authorizationUrl: "a", tokenUrl: "t", refreshUrl: "r", scopes: { read: "" }, pkceRequired: true }]
    ] as const;
    for (const [flow, original, expected] of cases) {
      const wrap = (value: unknown) => ({ ...base(), securitySchemes: {
        oauth: { oauth2SecurityScheme: { flows: { [flow]: value } } }
      } });
      assertPayload(wrap(original), wrap(expected));
    }
  });

  it("does not mutate the source while omitting defaults and replacing excluded signatures", () => {
    const card = { ...base(), capabilities: { extensions: [{ required: false, params: {} }] }, signatures: ["stale"] };
    const before = JSON.stringify(card), key = independentKey();
    const signed = signCard(card, key);
    expect(JSON.stringify(card)).toBe(before);
    assertPayload(card, { ...base(), capabilities: { extensions: [{ params: {} }] } });
    expect(signCard({ ...card, signatures: [] }, key)).toEqual(signed);
  });
});
