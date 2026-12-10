import { describe, expect, it, vi } from "vitest";
import { A2AClientError, A2AHttpClient, createA2AAgentCardAuthProfile, evaluateA2AAuthPolicy, type JsonObject } from "./index.js";

const origin = "https://remote.example";
const card = (extra: JsonObject = {}): JsonObject => ({
  name: "Remote", url: `${origin}/rpc`,
  supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/rpc" }],
  capabilities: { streaming: true }, ...extra
});
const secured = (scheme: JsonObject): JsonObject => card({
  securitySchemes: { credential: scheme },
  securityRequirements: [{ schemes: { credential: { list: ["read"] } } }]
});
const json = (value: unknown, headers: HeadersInit = {}) => new Response(JSON.stringify(value), { headers });
const bearer = { httpAuthSecurityScheme: { scheme: "Bearer" } };
const requestOptions = { rpcId: "rpc-1" };
const reply = () => json({ jsonrpc: "2.0", id: "rpc-1", result: {} });
async function collect(items: AsyncIterable<JsonObject>): Promise<JsonObject[]> {
  const results: JsonObject[] = [];
  for await (const item of items) results.push(item);
  return results;
}

type StreamMethod = "SendStreamingMessage" | "SubscribeToTask" | "message/stream" | "tasks/resubscribe";
const streamMethods: StreamMethod[] = ["SendStreamingMessage", "SubscribeToTask", "message/stream", "tasks/resubscribe"];
const stream = (client: A2AHttpClient, method: StreamMethod) => {
  if (method === "message/stream") return client.streamMessage({ content: "hello" }, requestOptions);
  if (method === "tasks/resubscribe") return client.resubscribeTask({ taskId: "task-1" }, requestOptions);
  return collect(client.streamV1(method, { id: "task-1" }, requestOptions));
};
const streamReply = (v1: boolean) => new Response(`data: ${JSON.stringify({
  jsonrpc: "2.0", id: "rpc-1", result: v1
    ? { task: { id: "task-1", contextId: "context-1", status: { state: "TASK_STATE_COMPLETED" } } }
    : { kind: "task", id: "task-1", contextId: "context-1", status: { state: "completed" } }
})}\n\n`, { headers: { "Content-Type": "text/event-stream" } });

describe("A2A streaming preflight", () => {
  it.each(streamMethods)("B1 %s refuses false or absent streaming with no fetch", async (method) => {
    const absent = card();
    delete absent.capabilities;
    for (const agentCard of [card({ capabilities: { streaming: false } }), card({ capabilities: {} }), absent]) {
      const fetchImpl = vi.fn(async () => streamReply(!method.includes("/")));
      const client = new A2AHttpClient({ endpointUrl: origin, agentCard, fetch: fetchImpl });
      await expect(stream(client, method)).rejects.toMatchObject({
        name: "A2AClientError", message: expect.stringMatching(/streaming not supported/), details: { requestSent: false }
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it.each(streamMethods)("B2 %s proceeds only with explicit streaming true", async (method) => {
    const fetchImpl = vi.fn(async () => streamReply(!method.includes("/")));
    const client = new A2AHttpClient({ endpointUrl: origin, agentCard: card(), fetch: fetchImpl });
    await stream(client, method);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("B3 preserves legacy direct-URL streaming without discovery", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => streamReply(false));
    const client = new A2AHttpClient({ endpointUrl: `${origin}/rpc`, fetch: fetchImpl });
    await client.streamMessage({ content: "hello" }, requestOptions);
    await client.resubscribeTask({ taskId: "task-1" }, requestOptions);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "POST"]);
  });
});

describe.each(["legacy", "v1"] as const)("A2A %s card freshness", (mode) => {
  function peer(responses: (() => Response)[], staticCard?: JsonObject) {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = new A2AHttpClient({ endpointUrl: origin, agentCardUrl: `${origin}/.well-known/agent-card.json`, agentCard: staticCard,
      fetch: async (url, init = {}) => {
        calls.push({ url: String(url), init });
        if (init.method !== "GET") return reply();
        const next = responses.shift();
        if (!next) throw new Error("Unexpected discovery");
        return next();
      } });
    const use = () => mode === "v1" ? client.requestV1("GetTask", {}, requestOptions) : client.fetchAgentCard();
    const gets = () => calls.filter(({ init }) => init.method === "GET");
    return { client, calls, use, gets };
  }

  it("C1 honors max-age, conditionally revalidates 304, and replaces on 200", async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const changed = card({ name: "Changed", url: `${origin}/new`,
      supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/new" }] });
    const remote = peer([
      () => json(card(), { "Cache-Control": "max-age=2", ETag: '"first"', "Last-Modified": "Mon, 16 Nov 2026 00:00:00 GMT" }),
      () => new Response(null, { status: 304, headers: { "Cache-Control": "max-age=4", ETag: '"second"' } }),
      () => json(changed, { "Cache-Control": "max-age=10", ETag: '"third"' })
    ]);
    try {
      await remote.use();
      now += 1999;
      await remote.use();
      expect(remote.gets()).toHaveLength(1);
      now += 1;
      const retained = await remote.use();
      expect(remote.gets()).toHaveLength(2);
      const conditional = new Headers(remote.gets()[1]?.init.headers);
      expect(conditional.get("If-None-Match")).toBe('"first"');
      expect(conditional.get("If-Modified-Since")).toBe("Mon, 16 Nov 2026 00:00:00 GMT");
      if (mode === "legacy") expect(retained).toMatchObject({ card: { name: "Remote" } });
      else expect(remote.calls.at(-1)?.url).toBe(`${origin}/rpc`);
      now += 3999;
      await remote.use();
      expect(remote.gets()).toHaveLength(2);
      now += 1;
      const replaced = await remote.use();
      expect(remote.gets()).toHaveLength(3);
      expect(new Headers(remote.gets()[2]?.init.headers).get("If-None-Match")).toBe('"second"');
      if (mode === "legacy") expect(replaced).toMatchObject({ card: { name: "Changed" } });
      else expect(remote.calls.at(-1)?.url).toBe(`${origin}/new`);
      await remote.use();
      expect(remote.gets()).toHaveLength(3);
    } finally { clock.mockRestore(); }
  });

  it("C2 defaults to 300 seconds and preserves freshness metadata on a headerless 304", async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const remote = peer([() => json(card(), { ETag: '"first"' }), () => new Response(null, { status: 304 })]);
    try {
      await remote.use();
      now += 299999;
      await remote.use();
      expect(remote.gets()).toHaveLength(1);
      now += 1;
      await remote.use();
      expect(remote.gets()).toHaveLength(2);
      now += 299999;
      await remote.use();
      expect(remote.gets()).toHaveLength(2);
    } finally { clock.mockRestore(); }
  });

  it("C3 never retains no-store cards or their validators", async () => {
    const response = () => json(card(), { "Cache-Control": "max-age=500, no-store", ETag: '"private"' });
    const remote = peer([response, response]);
    await remote.use();
    await remote.use();
    expect(remote.gets()).toHaveLength(2);
    expect(new Headers(remote.gets()[1]?.init.headers).get("If-None-Match")).toBeNull();
  });

  it("C4 revalidates no-cache cards on every use with Last-Modified alone", async () => {
    const modified = "Mon, 16 Nov 2026 00:00:00 GMT";
    const remote = peer([
      () => json(card(), { "Cache-Control": "no-cache, max-age=500", "Last-Modified": modified }),
      () => new Response(null, { status: 304 }), () => new Response(null, { status: 304 })
    ]);
    await remote.use();
    await remote.use();
    await remote.use();
    expect(remote.gets()).toHaveLength(3);
    for (const { init } of remote.gets().slice(1)) {
      expect(new Headers(init.headers).get("If-None-Match")).toBeNull();
      expect(new Headers(init.headers).get("If-Modified-Since")).toBe(modified);
    }
  });

  it("C5 never refetches an explicitly supplied static card", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const remote = peer([], card());
    try {
      await remote.use();
      clock.mockReturnValue(9_000_000);
      await remote.use();
      expect(remote.gets()).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it("C6 does not use an expired card after a failed revalidation", async () => {
    const remote = peer([
      () => json(card(), { "Cache-Control": "max-age=0", ETag: '"first"' }),
      () => new Response(null, { status: 503 }),
      () => new Response(null, { status: 304, headers: { "Cache-Control": "max-age=30" } })
    ]);
    await remote.use();
    const before = remote.calls.filter(({ init }) => init.method === "POST").length;
    await expect(remote.use()).rejects.toBeInstanceOf(A2AClientError);
    expect(remote.calls.filter(({ init }) => init.method === "POST")).toHaveLength(before);
    await remote.use();
    expect(remote.gets()).toHaveLength(3);
  });

  it("C7 refuses an unsolicited 304 without a cached representation", async () => {
    const remote = peer([() => new Response(null, { status: 304 })]);
    await expect(remote.use()).rejects.toBeInstanceOf(A2AClientError);
    expect(remote.calls).toHaveLength(1);
  });
});

describe("A2A v1 auth declarations", () => {
  it("A1 normalizes v1 bearer requirements exactly like legacy requirements", () => {
    const legacy = card({ securitySchemes: { credential: { type: "http", scheme: "Bearer" } }, security: [{ credential: ["read"] }] });
    for (const headers of [undefined, { Authorization: "Bearer fixture" }]) {
      const oldReport = evaluateA2AAuthPolicy(legacy, { policy: "enforce", headers });
      const report = evaluateA2AAuthPolicy(secured(bearer), { policy: "enforce", headers });
      expect(report).toMatchObject({ ok: oldReport.ok, required: true, authenticated: oldReport.authenticated,
        satisfiedSchemeIds: oldReport.satisfiedSchemeIds, missingSchemeIds: oldReport.missingSchemeIds, issues: oldReport.issues });
      expect(report.profile.requirements[0]?.schemes).toEqual([{ schemeId: "credential", scopes: ["read"] }]);
    }
  });

  it("A2 enforces v1 bearer requirements before RPC and sends a configured bearer", async () => {
    const calls: RequestInit[] = [];
    const client = new A2AHttpClient({ endpointUrl: origin, agentCard: secured(bearer), authPolicy: "enforce",
      fetch: async (_url, init = {}) => { calls.push(init); return reply(); } });
    await expect(client.requestV1("SendMessage", {}, requestOptions)).rejects.toBeInstanceOf(A2AClientError);
    expect(calls).toHaveLength(0);
    await expect(client.requestV1("SendMessage", {}, { ...requestOptions, headers: { Authorization: "Bearer fixture" } })).resolves.toEqual({});
    expect(calls).toHaveLength(1);
    expect(new Headers(calls[0]?.headers).get("Authorization")).toBe("Bearer fixture");
  });

  it("A3 supports the v1 header API key variant and per-call enforcement", async () => {
    const calls: RequestInit[] = [];
    const agentCard = secured({ apiKeySecurityScheme: { location: "header", name: "X-Peer-Key" } });
    const client = new A2AHttpClient({ endpointUrl: origin, agentCard, headers: { "X-Peer-Key": "fixture" },
      fetch: async (_url, init = {}) => { calls.push(init); return reply(); } });
    await expect(client.requestV1("GetTask", {}, { ...requestOptions, authPolicy: "enforce" })).resolves.toEqual({});
    expect(new Headers(calls[0]?.headers).get("X-Peer-Key")).toBe("fixture");
    expect(evaluateA2AAuthPolicy(agentCard, { policy: "enforce" }).ok).toBe(false);
  });

  it("A4 normalizes OAuth2, OpenID Connect and mTLS without claiming TLS credentials", () => {
    const schemes: [JsonObject, string, boolean][] = [
      [{ oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: `${origin}/token`, scopes: { read: "Read" } } } } }, "oauth2", true],
      [{ openIdConnectSecurityScheme: { openIdConnectUrl: `${origin}/openid` } }, "openIdConnect", true],
      [{ mtlsSecurityScheme: {} }, "mutualTLS", false]
    ];
    for (const [scheme, type, ok] of schemes) {
      const report = evaluateA2AAuthPolicy(secured(scheme), { policy: "enforce", headers: { Authorization: "Bearer fixture" } });
      expect(report.profile.schemes[0]?.type).toBe(type);
      expect(report.ok).toBe(ok);
    }
    expect(createA2AAgentCardAuthProfile(secured(schemes[0]![0])).schemes[0]?.scopes).toEqual(["read"]);
  });

  it("A5 fails closed on unknown or ambiguous security variants", async () => {
    const schemes: JsonObject[] = [{ futureSecurityScheme: {} }, { ...bearer, apiKeySecurityScheme: { location: "header", name: "X-Key" } }];
    for (const scheme of schemes) {
      const agentCard = secured(scheme);
      expect(evaluateA2AAuthPolicy(agentCard, { policy: "enforce", headers: { Authorization: "Bearer fixture" } })).toMatchObject({
        ok: false, issues: expect.arrayContaining([expect.objectContaining({ code: "unsupported_auth_scheme" })])
      });
      const fetchImpl = vi.fn(async () => reply());
      await expect(new A2AHttpClient({ endpointUrl: origin, agentCard, authPolicy: "enforce", fetch: fetchImpl })
        .requestV1("GetTask", {}, requestOptions)).rejects.toBeInstanceOf(A2AClientError);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("A7 rejects mixed unknown oneof arms and missing HTTP schemes", () => {
    const schemes: JsonObject[] = [
      { ...bearer, futureSecurityScheme: {} },
      { type: "http", scheme: "Bearer", futureSecurityScheme: {} },
      { httpAuthSecurityScheme: {} }
    ];
    for (const scheme of schemes) {
      expect(evaluateA2AAuthPolicy(secured(scheme), { policy: "enforce", headers: { Authorization: "Bearer fixture" } })).toMatchObject({
        ok: false, issues: expect.arrayContaining([expect.objectContaining({ code: "unsupported_auth_scheme" })])
      });
    }
  });

  it("A6 rejects malformed v1 requirement containers rather than allowing anonymous access", () => {
    for (const securityRequirements of [{}, [null], [{ schemes: null }], [{ schemes: { credential: { list: "read" } } }]]) {
      expect(evaluateA2AAuthPolicy(card({ securitySchemes: { credential: bearer }, securityRequirements }), { policy: "enforce" }).ok).toBe(false);
    }
  });
});

// Both protocols use the same credential evaluator; unknown HTTP schemes must not
// inherit the presence-only check that used to accept unrelated Authorization headers.
describe.each(["legacy", "v1"] as const)("A2A %s HTTP auth scheme matching", (mode) => {
  const httpCard = (scheme: string) => mode === "v1"
    ? secured({ httpAuthSecurityScheme: { scheme } })
    : card({ securitySchemes: { credential: { type: "http", scheme } }, security: [{ credential: [] }] });
  const use = (client: A2AHttpClient) => mode === "v1"
    ? client.requestV1("GetTask", {}, requestOptions) : client.getTask({ taskId: "task-1" }, requestOptions);

  it.each([
    ["Digest", "Bearer fixture"], ["Digest", "Basic fixture"],
    ["Unknown", "Bearer fixture"], ["Unknown", "Basic fixture"],
    ["Token", "Token  "], ["Bearer", "Basic fixture"], ["Basic", "Bearer fixture"],
    // RFC 7235 auth-scheme is a token: a malformed declared scheme can never be matched, even by an identical header.
    ["Digest,", "Digest, fixture"], ["Token:", "Token: fixture"], ["a/b", "a/b fixture"], ["Bearer\"", "Bearer\" fixture"],
    // U+212A KELVIN SIGN lowercases to ASCII "k": the declaration is validated before any case folding.
    ["To\u212Aen", "Token fixture"], ["Bas\u0130c", "Basic fixture"]
  ])("R1 refuses %s when the Authorization header is %s before RPC", async (scheme, authorization) => {
    const agentCard = httpCard(scheme);
    const headers = { Authorization: authorization };
    const fetchImpl = vi.fn(async () => reply());
    const client = new A2AHttpClient({ endpointUrl: origin, agentCard, headers, authPolicy: "enforce", fetch: fetchImpl });
    await expect(use(client)).rejects.toBeInstanceOf(A2AClientError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(evaluateA2AAuthPolicy(agentCard, { policy: "enforce", headers })).toMatchObject({
      ok: false, authenticated: false, satisfiedSchemeIds: [], missingSchemeIds: ["credential"]
    });
  });

  // A declared scheme the client cannot evaluate is satisfied only by a credential of that exact scheme (RFC 7235 token, case-insensitive).
  it.each([["bearer", "Bearer fixture"], ["bAsIc", "Basic fixture"], ["Digest", "digest fixture"], ["Token", "Token fixture"]])(
    "R1 accepts %s with a matching %s header case-insensitively", async (scheme, authorization) => {
      const agentCard = httpCard(scheme);
      const headers = { Authorization: authorization };
      const fetchImpl = vi.fn(async () => reply());
      const client = new A2AHttpClient({ endpointUrl: origin, agentCard, headers, authPolicy: "enforce", fetch: fetchImpl });
      await use(client);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(evaluateA2AAuthPolicy(agentCard, { policy: "enforce", headers }).ok).toBe(true);
    }
  );
});

const oauthFlows: { arm: string; flow: JsonObject; requiredUrls: string[] }[] = [
  { arm: "authorizationCode", flow: { authorizationUrl: `${origin}/authorize`, tokenUrl: `${origin}/token`, scopes: { read: "Read" } }, requiredUrls: ["authorizationUrl", "tokenUrl"] },
  { arm: "clientCredentials", flow: { tokenUrl: `${origin}/token`, scopes: { read: "Read" } }, requiredUrls: ["tokenUrl"] },
  { arm: "deviceCode", flow: { deviceAuthorizationUrl: `${origin}/device`, tokenUrl: `${origin}/token`, scopes: { read: "Read" } }, requiredUrls: ["deviceAuthorizationUrl", "tokenUrl"] },
  { arm: "implicit", flow: { authorizationUrl: `${origin}/authorize`, scopes: { read: "Read" } }, requiredUrls: ["authorizationUrl"] },
  { arm: "password", flow: { tokenUrl: `${origin}/token`, scopes: { read: "Read" } }, requiredUrls: ["tokenUrl"] }
];
const validClientCredentials: JsonObject = { tokenUrl: `${origin}/token`, scopes: { read: "Read" } };
const malformedAuthSchemes: [string, JsonObject][] = [
  ["missing flows", { oauth2SecurityScheme: {} }],
  ["null flows", { oauth2SecurityScheme: { flows: null } }],
  ["array flows", { oauth2SecurityScheme: { flows: [] } }],
  ["empty flows", { oauth2SecurityScheme: { flows: {} } }],
  ["unknown flow arm", { oauth2SecurityScheme: { flows: { futureFlow: validClientCredentials } } }],
  ["two recognized flow arms", { oauth2SecurityScheme: { flows: { clientCredentials: validClientCredentials, password: validClientCredentials } } }],
  ["recognized and unknown flow arms", { oauth2SecurityScheme: { flows: { clientCredentials: validClientCredentials, futureFlow: {} } } }],
  ["null flow arm", { oauth2SecurityScheme: { flows: { clientCredentials: null } } }],
  ["non-URL tokenUrl", { oauth2SecurityScheme: { flows: { clientCredentials: { ...validClientCredentials, tokenUrl: "not a URL" } } } }],
  ["array scopes", { oauth2SecurityScheme: { flows: { clientCredentials: { ...validClientCredentials, scopes: [] } } } }],
  ["non-string scope description", { oauth2SecurityScheme: { flows: { clientCredentials: { ...validClientCredentials, scopes: { read: 1 } } } } }],
  ["missing OIDC URL", { openIdConnectSecurityScheme: {} }],
  ["relative OIDC URL", { openIdConnectSecurityScheme: { openIdConnectUrl: "/openid" } }],
  ["HTTP OIDC URL", { openIdConnectSecurityScheme: { openIdConnectUrl: "http://remote.example/openid" } }],
  ["non-URL OIDC value", { openIdConnectSecurityScheme: { openIdConnectUrl: "not a URL" } }],
  ...oauthFlows.flatMap(({ arm, flow, requiredUrls }): [string, JsonObject][] => [...requiredUrls, "scopes"].map((field) => {
    const incomplete = { ...flow };
    delete incomplete[field];
    return [`${arm} missing ${field}`, { oauth2SecurityScheme: { flows: { [arm]: incomplete } } }];
  }))
];

describe("A2A v1 OAuth declaration validation", () => {
  it.each(malformedAuthSchemes)("R2 refuses %s even with a Bearer header", async (_label, scheme) => {
    const agentCard = secured(scheme);
    const headers = { Authorization: "Bearer fixture" };
    const fetchImpl = vi.fn(async () => reply());
    const client = new A2AHttpClient({ endpointUrl: origin, agentCard, headers, authPolicy: "enforce", fetch: fetchImpl });
    await expect(client.requestV1("GetTask", {}, requestOptions)).rejects.toMatchObject({
      name: "A2AClientError", details: { requestSent: false }
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(evaluateA2AAuthPolicy(agentCard, { policy: "enforce", headers })).toMatchObject({
      ok: false, authenticated: false, issues: expect.arrayContaining([expect.objectContaining({ code: "unsupported_auth_scheme" })])
    });
  });

  it.each(oauthFlows)("R2 accepts well-formed $arm with Bearer", async ({ arm, flow }) => {
    const fetchImpl = vi.fn(async () => reply());
    const client = new A2AHttpClient({ endpointUrl: origin, agentCard: secured({ oauth2SecurityScheme: { flows: { [arm]: flow } } }),
      headers: { Authorization: "Bearer fixture" }, authPolicy: "enforce", fetch: fetchImpl });
    await expect(client.requestV1("GetTask", {}, requestOptions)).resolves.toEqual({});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("R2 accepts an absolute HTTPS OIDC URL with Bearer", async () => {
    const fetchImpl = vi.fn(async () => reply());
    const client = new A2AHttpClient({ endpointUrl: origin,
      agentCard: secured({ openIdConnectSecurityScheme: { openIdConnectUrl: `${origin}/.well-known/openid-configuration` } }),
      headers: { Authorization: "Bearer fixture" }, authPolicy: "enforce", fetch: fetchImpl });
    await expect(client.requestV1("GetTask", {}, requestOptions)).resolves.toEqual({});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("A2A discovery redirect freshness", () => {
  it.each(["rotated", "unchanged", "unrelated 304"])("R3 revisits discovery for a %s redirect target", async (target) => {
    const discovery = `${origin}/.well-known/agent-card.json`;
    const oldUrl = `${origin}/cards/old.json`;
    const newUrl = `${origin}/cards/new.json`;
    const modified = "Mon, 16 Nov 2026 00:00:00 GMT";
    let now = 1_000_000;
    let expired = false;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const calls: { url: string; headers: Headers }[] = [];
    const client = new A2AHttpClient({ endpointUrl: origin, agentCardUrl: discovery, fetch: async (url, init = {}) => {
      calls.push({ url: String(url), headers: new Headers(init.headers) });
      if (String(url) === discovery) return new Response(null, { status: 302, headers: {
        Location: expired && target !== "unchanged" ? newUrl : oldUrl
      } });
      if (String(url) === oldUrl) return expired
        ? new Response(null, { status: 304, headers: { "Cache-Control": "max-age=60" } })
        : json(card(), { "Cache-Control": "max-age=1", ETag: '"old"', "Last-Modified": modified });
      if (String(url) === newUrl) return target === "unrelated 304"
        ? new Response(null, { status: 304 })
        : json(card({ name: "New", url: `${origin}/new-rpc`, securitySchemes: { credential: bearer } }), { "Cache-Control": "max-age=60" });
      throw new Error("Unexpected URL");
    } });
    try {
      await expect(client.fetchAgentCard()).resolves.toMatchObject({ card: { name: "Remote" } });
      now += 1000;
      expired = true;
      if (target === "unrelated 304") await expect(client.fetchAgentCard()).rejects.toBeInstanceOf(A2AClientError);
      else await expect(client.fetchAgentCard()).resolves.toMatchObject({ card: target === "rotated"
        ? { name: "New", url: `${origin}/new-rpc`, securitySchemes: { credential: bearer } } : { name: "Remote" } });
      expect(calls.map(({ url }) => url)).toEqual([discovery, oldUrl, discovery, target === "unchanged" ? oldUrl : newUrl]);
      for (const call of [calls[0]!, calls[1]!, calls[2]!]) {
        expect(call.headers.get("If-None-Match")).toBeNull();
        expect(call.headers.get("If-Modified-Since")).toBeNull();
      }
      expect(calls[3]!.headers.get("If-None-Match")).toBe(target === "unchanged" ? '"old"' : null);
      expect(calls[3]!.headers.get("If-Modified-Since")).toBe(target === "unchanged" ? modified : null);
    } finally { clock.mockRestore(); }
  });
});
