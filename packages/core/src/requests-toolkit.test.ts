/**
 * The requests toolkit: http_get, http_post, http_put, http_patch and http_delete against an allow-list of origins.
 * Every case uses a recording stand-in for fetch and an injected resolver, so nothing here touches the network.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchUrlResolver } from "./fetch-url-tool.js";
import {
  createRequestsToolkit,
  REQUESTS_TOOLKIT_MAX_BODY_BYTES,
  REQUESTS_TOOLKIT_MAX_RESPONSE_BYTES,
  RequestsToolError,
  type RequestsToolkitOptions,
} from "./requests-toolkit.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "./types.js";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: string | undefined;
}

const PUBLIC = "https://api.example.test";
const resolver: FetchUrlResolver = async (hostname) => {
  if (hostname === "api.example.test" || hostname === "other.example.test") return [{ address: "93.184.216.34", family: 4 }];
  if (hostname === "internal.example.test") return [{ address: "10.1.2.3", family: 4 }];
  if (hostname === "mixed.example.test") return [{ address: "93.184.216.35", family: 4 }, { address: "127.0.0.1", family: 4 }];
  throw new Error(`ENOTFOUND ${hostname}`);
};

function harness(respond: (seen: Seen) => Response | Promise<Response> = () => Response.json({ ok: true }), extra: Partial<RequestsToolkitOptions> = {}) {
  const calls: Seen[] = [];
  const fetchStandIn = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const seen: Seen = {
      method: String(init?.method),
      url: String(url),
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
      redirect: init?.redirect,
    };
    calls.push(seen);
    return await respond(seen);
  };
  const options: RequestsToolkitOptions = { allowedDomains: [PUBLIC], fetch: fetchStandIn, resolve: resolver, ...extra };
  const tools = createRequestsToolkit(options);
  const tool = (name: string): ToolDefinition => {
    const found = tools.find((t) => t.name === name);
    if (found === undefined) throw new Error(`no tool ${name}`);
    return found;
  };
  return { calls, tools, tool };
}

const context = (signal?: AbortSignal): ToolExecutionContext => ({ ...(signal !== undefined ? { signal } : {}) }) as unknown as ToolExecutionContext;
const run = async (tool: ToolDefinition, input: JsonObject, signal?: AbortSignal): Promise<JsonObject> =>
  (await tool.execute(input, context(signal))) as JsonObject;

async function failure(promise: Promise<unknown>): Promise<RequestsToolError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RequestsToolError);
    return error as RequestsToolError;
  }
  throw new Error("expected the call to fail");
}

describe("createRequestsToolkit in local-only mode", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses an address elsewhere before it looks the host name up", async () => {
    const names: string[] = [];
    const { calls, tool } = harness(undefined, {
      resolve: async (hostname) => {
        names.push(hostname);
        return await resolver(hostname);
      },
    });
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    await expect(run(tool("http_get"), { url: `${PUBLIC}/a` })).rejects.toThrow("OMEGA_LOCAL_ONLY=1");
    expect(names).toEqual([]);
    vi.stubEnv("OMEGA_LOCAL_ONLY", undefined);
    expect((await run(tool("http_get"), { url: `${PUBLIC}/a` })).status).toBe(200);
    expect(names).toEqual(["api.example.test"]);
    expect(calls).toHaveLength(1);
  });
});

describe("createRequestsToolkit", () => {
  it("builds http_get, http_post, http_put, http_patch and http_delete by default", () => {
    const { tools } = harness();
    expect(tools.map((t) => t.name)).toEqual(["http_get", "http_post", "http_put", "http_patch", "http_delete"]);
  });

  it("write tools ask for approval on every call and http_get never does", () => {
    const { tool } = harness();
    const get = tool("http_get").annotations;
    expect(get?.readOnly).toBe(true);
    expect(get?.risk).toBe("low");
    expect(get?.approval?.mode).toBe("never");
    for (const [name, risk, method] of [["http_post", "medium", "POST"], ["http_put", "medium", "PUT"], ["http_patch", "medium", "PATCH"], ["http_delete", "high", "DELETE"]] as const) {
      const annotations = tool(name).annotations;
      expect(annotations?.risk).toBe(risk);
      expect(annotations?.approval?.mode).toBe("always");
      expect(annotations?.approval?.reason).toBe(`${method} to ${PUBLIC}`);
    }
  });

  it("writeTools false drops the write tools and a non-boolean writeTools throws", () => {
    expect(harness(undefined, { writeTools: false }).tools.map((t) => t.name)).toEqual(["http_get"]);
    expect(() => createRequestsToolkit({ allowedDomains: [PUBLIC], writeTools: "no" as unknown as boolean })).toThrow(TypeError);
    expect(() => createRequestsToolkit({ allowedDomains: [] })).toThrow(TypeError);
    expect(() => createRequestsToolkit({ allowedDomains: ["https://api.example.test/path"] })).toThrow(TypeError);
  });

  it("refuses a url whose origin is not in allowedDomains before any request", async () => {
    const { tool, calls } = harness();
    for (const url of ["https://other.example.test/x", "http://api.example.test/x", "https://api.example.test.evil.test/x", "ftp://api.example.test/x"]) {
      const error = await failure(run(tool("http_get"), { url }));
      expect(error.code).toBe("domain_not_allowed");
    }
    expect((await failure(run(tool("http_get"), { url: "not a url" }))).code).toBe("invalid_input");
    expect(calls).toHaveLength(0);
  });

  it("refuses a host that resolves to a loopback or private address unless allowPrivateHosts names it", async () => {
    const origins = ["https://internal.example.test", "https://mixed.example.test", PUBLIC];
    const { tool, calls } = harness(undefined, { allowedDomains: origins });
    expect((await failure(run(tool("http_get"), { url: "https://internal.example.test/a" }))).code).toBe("non_public_address");
    expect((await failure(run(tool("http_get"), { url: "https://mixed.example.test/a" }))).code).toBe("non_public_address");
    expect(calls).toHaveLength(0);
    const allowed = harness(undefined, { allowedDomains: origins, allowPrivateHosts: ["internal.example.test"] });
    await run(allowed.tool("http_get"), { url: "https://internal.example.test/a" });
    expect(allowed.calls).toHaveLength(1);
  });

  it("sends domain headers only to their exact origin and never on a redirect", async () => {
    const other = "https://other.example.test";
    const { tool, calls } = harness(
      (seen) => (seen.url.endsWith("/hop") ? new Response(null, { status: 302, headers: { location: `${other}/landed` } }) : Response.json({})),
      { allowedDomains: [PUBLIC, other], domainHeaders: { [PUBLIC]: { "x-team": "alpha" } } },
    );
    await run(tool("http_get"), { url: `${PUBLIC}/a` });
    await run(tool("http_get"), { url: `${other}/a` });
    await run(tool("http_get"), { url: `${PUBLIC}/hop` });
    expect(calls[0]?.headers["x-team"]).toBe("alpha");
    expect(calls[1]?.headers["x-team"]).toBeUndefined();
    expect(calls).toHaveLength(3); // the redirect is not followed, so no request reaches /landed
    expect(() => createRequestsToolkit({ allowedDomains: [PUBLIC], domainHeaders: { [other]: { a: "b" } } })).toThrow(TypeError);
    expect(() => createRequestsToolkit({ allowedDomains: [PUBLIC], domainHeaders: { [PUBLIC]: { "bad name": "b" } } })).toThrow(TypeError);
  });

  it("substitutes encoded pathParams and appends query values", async () => {
    const { tool, calls } = harness();
    await run(tool("http_get"), {
      url: `${PUBLIC}/users/{id}/files/{name}`,
      pathParams: { id: "a/b", name: "x y" },
      query: { q: "a&b", page: 2, deep: true },
    });
    expect(calls[0]?.url).toBe(`${PUBLIC}/users/a%2Fb/files/x%20y?q=a%26b&page=2&deep=true`);
    expect((await failure(run(tool("http_get"), { url: `${PUBLIC}/users/{id}`, pathParams: {} }))).code).toBe("invalid_input");
  });

  it("sends a JSON body for post, put and patch and refuses a body over the cap", async () => {
    const { tool, calls } = harness();
    for (const name of ["http_post", "http_put", "http_patch"]) await run(tool(name), { url: `${PUBLIC}/items`, body: { a: 1 } });
    expect(calls.map((c) => c.method)).toEqual(["POST", "PUT", "PATCH"]);
    expect(calls.every((c) => c.body === '{"a":1}' && c.headers["content-type"] === "application/json")).toBe(true);
    const huge = "x".repeat(REQUESTS_TOOLKIT_MAX_BODY_BYTES + 1);
    expect((await failure(run(tool("http_post"), { url: `${PUBLIC}/items`, body: huge }))).code).toBe("body_too_large");
    expect(calls).toHaveLength(3);
    await run(tool("http_delete"), { url: `${PUBLIC}/items/1` });
    expect(calls[3]?.method).toBe("DELETE");
  });

  it("does not follow redirects and reports a location only inside allowedDomains", async () => {
    const { tool, calls } = harness((seen) =>
      new Response(null, { status: 302, headers: { location: seen.url.endsWith("/in") ? `${PUBLIC}/elsewhere` : "https://evil.example.test/steal" } }));
    const inside = await run(tool("http_get"), { url: `${PUBLIC}/in` });
    const outside = await run(tool("http_get"), { url: `${PUBLIC}/out` });
    expect(inside.status).toBe(302);
    expect(inside.location).toBe(`${PUBLIC}/elsewhere`);
    expect(outside.status).toBe(302);
    expect(outside).not.toHaveProperty("location");
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.redirect === "manual")).toBe(true);
  });

  it("caps the response body and marks it truncated", async () => {
    const { tool } = harness(() => new Response("y".repeat(300), { headers: { "content-type": "text/plain" } }), { maxResponseBytes: 100 });
    const out = await run(tool("http_get"), { url: `${PUBLIC}/big` });
    expect(out.body).toBe("y".repeat(100));
    expect(out.truncated).toBe(true);
    expect(out.contentType).toBe("text/plain");
    expect(out.status).toBe(200);
    const small = await run(harness(() => new Response("ok")).tool("http_get"), { url: `${PUBLIC}/s` });
    expect(small.truncated).toBe(false);
    expect(REQUESTS_TOOLKIT_MAX_RESPONSE_BYTES).toBe(1024 * 1024);
    expect(() => createRequestsToolkit({ allowedDomains: [PUBLIC], maxResponseBytes: REQUESTS_TOOLKIT_MAX_RESPONSE_BYTES + 1 })).toThrow(TypeError);
  });

  it("an aborted signal stops before the request and a timeout aborts the request", async () => {
    const first = harness();
    const controller = new AbortController();
    controller.abort();
    expect((await failure(run(first.tool("http_get"), { url: `${PUBLIC}/a` }, controller.signal))).code).toBe("aborted");
    expect(first.calls).toHaveLength(0);
    const slow = harness(
      (_seen) => new Promise<Response>(() => undefined),
      { timeoutMs: 20, fetch: (_url, init) => new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); }) },
    );
    expect((await failure(run(slow.tool("http_get"), { url: `${PUBLIC}/a` }))).code).toBe("timeout");
  });

  it("errors carry code, method, origin and status only, never path, query, body, header values or response text", async () => {
    const secretPath = "/path-marker";
    const { tool } = harness(() => { throw new Error("boom query-marker body-marker header-marker"); }, { domainHeaders: { [PUBLIC]: { authorization: "header-marker" } } });
    const error = await failure(run(tool("http_post"), { url: `${PUBLIC}${secretPath}`, query: { q: "query-marker" }, body: { b: "body-marker" } }));
    expect(error.code).toBe("http_unavailable");
    expect(error.method).toBe("POST");
    expect(error.origin).toBe(PUBLIC);
    const text = `${error.message} ${JSON.stringify(error)}`;
    for (const marker of ["path-marker", "query-marker", "body-marker", "header-marker"]) expect(text).not.toContain(marker);
  });

  it("ignores options and inputs that only Object.prototype holds", async () => {
    // A value only Object.prototype holds (prototype pollution) never counts, for options and for a call's input.
    const polluted = Object.prototype as unknown as Record<string, unknown>;
    const names = ["writeTools", "domainHeaders", "allowPrivateHosts", "timeoutMs", "url", "query"];
    try {
      polluted.writeTools = false;
      polluted.domainHeaders = { [PUBLIC]: { "x-polluted": "yes" } };
      polluted.allowPrivateHosts = ["internal.example.test"];
      polluted.timeoutMs = 1;
      polluted.url = "https://evil.example.test/";
      polluted.query = { polluted: "yes" };
      const { tools, tool, calls } = harness(undefined, { allowedDomains: [PUBLIC, "https://internal.example.test"] });
      expect(tools).toHaveLength(5);
      await run(tool("http_get"), { url: `${PUBLIC}/own` });
      expect(calls[0]?.headers["x-polluted"]).toBeUndefined();
      expect(calls[0]?.url).toBe(`${PUBLIC}/own`);
      expect((await failure(run(tool("http_get"), { url: "https://internal.example.test/a" }))).code).toBe("non_public_address");
      expect((await failure(run(tool("http_get"), {}))).code).toBe("invalid_input");
    } finally {
      for (const name of names) delete polluted[name];
    }
  });

  it("the built-in transport connects to the checked address and keeps the host name", async () => {
    const seen: { method?: string; host?: string; body: string }[] = [];
    let length: string | undefined;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        length = req.headers["content-length"];
        seen.push({ ...(req.method !== undefined ? { method: req.method } : {}), ...(req.headers.host !== undefined ? { host: req.headers.host } : {}), body });
        res.setHeader("content-type", "application/json");
        res.end('{"echo":true}');
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const port = (server.address() as AddressInfo).port;
      const origin = `http://svc.localhost:${port}`;
      const tools = createRequestsToolkit({ allowedDomains: [origin], allowPrivateHosts: ["svc.localhost"], resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
      const post = tools.find((t) => t.name === "http_post") as ToolDefinition;
      const out = await run(post, { url: `${origin}/items`, body: { n: 1 } });
      expect(out).toMatchObject({ status: 200, body: '{"echo":true}', truncated: false });
      expect(length).toBe("7");
      expect(seen).toEqual([{ method: "POST", host: `svc.localhost:${port}`, body: '{"n":1}' }]);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it("a resolver that never answers is stopped by the timeout and by an abort", async () => {
    const hung: FetchUrlResolver = () => new Promise(() => undefined);
    const timed = harness(undefined, { resolve: hung, timeoutMs: 20 });
    expect((await failure(run(timed.tool("http_get"), { url: `${PUBLIC}/a` }))).code).toBe("timeout");
    const controller = new AbortController();
    const aborted = harness(undefined, { resolve: hung });
    const pending = failure(run(aborted.tool("http_get"), { url: `${PUBLIC}/a` }, controller.signal));
    controller.abort();
    expect((await pending).code).toBe("aborted");
  });

  it("refuses a URL over 2048 characters after pathParams and query are applied", async () => {
    const { tool, calls } = harness();
    const long = "a".repeat(3000);
    expect((await failure(run(tool("http_get"), { url: `${PUBLIC}/users/{id}`, pathParams: { id: long } }))).code).toBe("invalid_input");
    expect((await failure(run(tool("http_get"), { url: `${PUBLIC}/users`, query: { q: long } }))).code).toBe("invalid_input");
    const many: Record<string, string> = {};
    for (let i = 0; i < 30; i += 1) many[`k${i}`] = "v".repeat(100);
    expect((await failure(run(tool("http_get"), { url: `${PUBLIC}/users`, query: many }))).code).toBe("invalid_input");
    expect(calls).toHaveLength(0);
  });

  it("writeTools that is not true or false throws the factory message without the value", () => {
    for (const value of ["off-marker", 1, null]) {
      const attempt = () => createRequestsToolkit({ allowedDomains: [PUBLIC], writeTools: value as unknown as boolean });
      expect(attempt).toThrow(TypeError);
      expect(attempt).toThrow(/^createRequestsToolkit: writeTools must be true or false\.$/);
    }
    expect(createRequestsToolkit({ allowedDomains: [PUBLIC], writeTools: true })).toHaveLength(5);
  });

  it("a signal option that is not an AbortSignal throws when the toolkit is built", () => {
    expect(() => createRequestsToolkit({ allowedDomains: [PUBLIC], signal: { aborted: false } as unknown as AbortSignal })).toThrow(TypeError);
    expect(createRequestsToolkit({ allowedDomains: [PUBLIC], signal: new AbortController().signal })).toHaveLength(5);
  });

  it("allowPrivateHosts refuses a non-string entry and one with a query, fragment or credentials", () => {
    for (const entry of [127, "internal.example.test?x", "internal.example.test#x", "user@internal.example.test"]) {
      expect(() => createRequestsToolkit({ allowedDomains: [PUBLIC], allowPrivateHosts: [entry as unknown as string] })).toThrow(TypeError);
    }
  });

  it("write tools are destructive, GET, PUT and DELETE are idempotent, and every tool tags external-api data", () => {
    const { tool } = harness();
    for (const [name, destructive, idempotent] of [
      ["http_get", false, true], ["http_post", true, false], ["http_put", true, true], ["http_patch", true, false], ["http_delete", true, true],
    ] as const) {
      const annotations = tool(name).annotations;
      expect(annotations?.destructive).toBe(destructive);
      expect(annotations?.idempotent).toBe(idempotent);
      expect(annotations?.dataClasses).toEqual(["external-api"]);
    }
  });

  it("the built-in transport opens a new connection for each call", async () => {
    let connections = 0;
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    server.on("connection", () => { connections += 1; });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const port = (server.address() as AddressInfo).port;
      const origin = `http://svc.localhost:${port}`;
      const tools = createRequestsToolkit({ allowedDomains: [origin], allowPrivateHosts: ["svc.localhost"], resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
      const get = tools.find((t) => t.name === "http_get") as ToolDefinition;
      await run(get, { url: `${origin}/a` });
      await run(get, { url: `${origin}/b` });
      expect(connections).toBe(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it("configuration errors do not repeat the configured value", () => {
    const attempt = () => createRequestsToolkit({ allowedDomains: ["https://user:hidden-marker@api.example.test"] });
    expect(attempt).toThrow(TypeError);
    expect(attempt).not.toThrow(/hidden-marker/);
  });
});
