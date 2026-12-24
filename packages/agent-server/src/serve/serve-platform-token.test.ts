// The platform's own token beside the serve token (OMEGA_SERVE_PLATFORM_TOKEN_DIGEST): a platform that runs a customer's
// agent holds only the customer's digest, so its own calls (a cron, a Test button) need a second bearer. Its caller is
// `{ kind: "service" }`, it reaches no more than the serve token does, it is dropped from the request once checked, and
// nothing changes while the variable is not set. Two layers: the front server before a recording Studio, and the real
// agent server (front, Studio, worker) on the bridge package's fake bridge. Synthetic tokens and loopback only.
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { studioOpenApiDocument } from "@omega/studio-protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RUNTIME_CAPABILITIES } from "../deploy/dockerfile.js";
import { startAgentServer, withoutServerToken, type AgentServerHandle } from "./agent-server.js";
import type { ServeAuthRequest } from "./auth/actions.js";
import { startFrontServer, type FrontServerOptions } from "./front-server.js";
import { SERVE_MOUNTS } from "./mounts/index.js";
import { LANGGRAPH_ROUTES } from "./mounts/langgraph/translate.js";
import { SERVES_THREAD_STREAM_SOCKETS } from "./mounts/langgraph/thread-stream-ws.js";
import type { ServeMount } from "./mounts/types.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { mintServeToken, serveTokenDigest } from "./token.js";

const DIGEST_ENV = "OMEGA_SERVE_PLATFORM_TOKEN_DIGEST";
const CREDENTIAL_ENV = "OMEGA_PLATFORM_CREDENTIAL_DIGEST";
const CUSTOMER = mintServeToken(),
  PLATFORM = mintServeToken(),
  WRONG = mintServeToken(),
  PRIVATE = mintServeToken(),
  CREDENTIAL = mintServeToken();
const PLATFORM_DIGEST = serveTokenDigest(PLATFORM);
const WITH = { [DIGEST_ENV]: PLATFORM_DIGEST };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const credential = { "x-omega-platform-authorization": `Bearer ${CREDENTIAL}` };
const ALICE = { "x-omega-project-authorization": "Bearer alice" };

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}
/** node:http, so a header given as an array goes out as that many header lines (fetch folds them into one). */
function send(
  url: string,
  pathname: string,
  headers: OutgoingHttpHeaders = {},
  method = "GET",
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url + pathname,
      {
        method,
        headers: {
          ...headers,
          ...(body === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(body)),
              }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}
/** All of an answer but its date and request id. */
const shape = ({ status, headers, body }: Reply) => ({
  status,
  body,
  headers: Object.fromEntries(
    Object.entries(headers).filter(([name]) => name !== "date" && name !== "x-request-id"),
  ),
});

/** A token-access route standing in for project code: answers the principal and every header it was handed. */
const projectRoute: ServeMount = {
  name: "fixture-project-route",
  matches: ({ pathname }) => pathname.startsWith("/project/"),
  access: () => "token",
  handle: (context) => {
    context.req.resume();
    context.sendJson(200, {
      principal: context.principal ?? null,
      headers: context.req.headers,
      raw: context.req.rawHeaders,
      distinct: context.req.headersDistinct,
    });
  },
};

type Authenticate = NonNullable<FrontServerOptions["authenticate"]>;
interface Fixture {
  readonly env?: NodeJS.ProcessEnv;
  readonly auth?: FrontServerOptions["auth"];
  readonly authenticate?: Authenticate;
  readonly extra?: Partial<FrontServerOptions>;
}
function optionsOf(fixture: Fixture, port: number): FrontServerOptions {
  return {
    host: "127.0.0.1",
    port: 0,
    tokenDigest: serveTokenDigest(CUSTOMER),
    upstream: { host: "127.0.0.1", port, token: PRIVATE },
    origins: new ServeOriginPolicy(["https://allowed.example"]),
    studioPage: false,
    draining: () => false,
    env: fixture.env ?? WITH,
    health: (request?: { readonly activity?: boolean }) => ({
      status: 200,
      body: {
        status: "ok",
        worker: "ready",
        deployment: null,
        ...(request?.activity === true ? { activity: { inFlight: 0 } } : {}),
      },
    }),
    mounts: [projectRoute, ...SERVE_MOUNTS],
    ...(fixture.auth === undefined ? {} : { auth: fixture.auth }),
    ...(fixture.authenticate === undefined ? {} : { authenticate: fixture.authenticate }),
    ...fixture.extra,
  } as unknown as FrontServerOptions;
}
async function front(fixture: Fixture = {}) {
  const reached: Array<{ line: string; headers: IncomingHttpHeaders; raw: string }> = [];
  const upstream = createServer((req, res) => {
    reached.push({
      line: `${req.method} ${req.url}`,
      headers: req.headers,
      raw: req.rawHeaders.join("\n"),
    });
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        upstream.close(() => resolve());
        upstream.closeAllConnections();
      }),
  );
  const server = await startFrontServer(
    optionsOf(fixture, (upstream.address() as AddressInfo).port),
  );
  cleanups.push(() => server.close(100));
  const url = `http://127.0.0.1:${server.port}`;
  return {
    reached,
    url,
    send: (pathname: string, headers?: OutgoingHttpHeaders, method?: string, body?: string) =>
      send(url, pathname, headers, method, body),
  };
}
/** Why the front refuses to start with this environment; undefined when it starts. */
async function startError(
  env: NodeJS.ProcessEnv,
  extra: Partial<FrontServerOptions> = {},
): Promise<string | undefined> {
  try {
    const server = await startFrontServer(optionsOf({ env, extra }, 9));
    cleanups.push(() => server.close(100));
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

describe("the platform's own token: who it is", () => {
  it("is { kind: 'service' } on the same server where the serve token stays { kind: 'token' }", async () => {
    const server = await front();
    for (const [token, kind, actor] of [
      [CUSTOMER, "token", "token"],
      [PLATFORM, "service", "service"],
    ] as const) {
      expect(
        JSON.parse((await server.send("/project/x", bearer(token))).body).principal,
        kind,
      ).toEqual({ kind });
      expect((await server.send("/studio/v1/runs", bearer(token))).status, kind).toBe(200);
      const seen = server.reached.at(-1)!;
      expect([seen.headers.authorization, seen.headers["x-omega-actor"]]).toEqual([
        `Bearer ${PRIVATE}`,
        actor,
      ]);
    }
  });

  it("is decided by the project's own handlers, which can tell it from the serve token", async () => {
    const server = await front({
      auth: {
        "*": (request: ServeAuthRequest) =>
          request.principal.kind === "service"
            ? { allow: false, status: 403, reason: "Not for the platform" }
            : { allow: true },
      },
    });
    expect((await server.send("/studio/v1/runs", bearer(CUSTOMER))).status).toBe(200);
    const refused = await server.send("/studio/v1/runs", bearer(PLATFORM));
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).error.message).toBe("Not for the platform");
    expect(server.reached).toHaveLength(1);
  });

  it("adds the activity count to /health, as the serve token does; no other caller gets it", async () => {
    const server = await front();
    for (const [headers, activity] of [
      [bearer(CUSTOMER), true],
      [bearer(PLATFORM), true],
      [bearer(WRONG), false],
      [{}, false],
      [{ "x-api-key": PLATFORM }, false],
      [{ authorization: [`Bearer ${PLATFORM}`, `Bearer ${PLATFORM}`] }, false],
    ] as const) {
      expect(
        Object.hasOwn(
          JSON.parse((await server.send("/health", headers as OutgoingHttpHeaders)).body),
          "activity",
        ),
      ).toBe(activity);
    }
  });
});

describe("the platform's own token: what is refused", () => {
  const BAD: ReadonlyArray<readonly [string, OutgoingHttpHeaders]> = [
    ["no token", {}],
    ["empty", { authorization: "" }],
    ["blank bearer", { authorization: "Bearer " }],
    ["wrong", bearer(WRONG)],
    ["another scheme", { authorization: `Basic ${PLATFORM}` }],
    ["no scheme", { authorization: PLATFORM }],
    ["one character more", bearer(`${PLATFORM}x`)],
    ["one character less", bearer(PLATFORM.slice(0, -1))],
    [
      "another case",
      bearer(PLATFORM.toLowerCase() === PLATFORM ? PLATFORM.toUpperCase() : PLATFORM.toLowerCase()),
    ],
    ["the digest as the token", bearer(PLATFORM_DIGEST)],
    ["two tokens in one header", { authorization: `Bearer ${PLATFORM} ${PLATFORM}` }],
    ["a list in one header", { authorization: `Bearer ${PLATFORM}, Bearer ${PLATFORM}` }],
    ["very long", bearer(PLATFORM + "a".repeat(12_000))],
    [
      "only in x-omega-platform-authorization",
      { "x-omega-platform-authorization": `Bearer ${PLATFORM}` },
    ],
    [
      "only in x-omega-project-authorization",
      { "x-omega-project-authorization": `Bearer ${PLATFORM}` },
    ],
  ];
  it("a wrong, missing, malformed or very long token gets the 401 a server without the variable gives, byte for byte, and reaches nothing", async () => {
    const server = await front(),
      without = await front({ env: {} });
    for (const pathname of [
      "/studio/v1/runs",
      "/project/x",
      "/mcp",
      "/a2a/x",
      "/metrics",
      "/assistants/x",
      "/threads/x",
    ]) {
      for (const [label, headers] of BAD) {
        const reply = await server.send(pathname, headers);
        expect(reply.status, `${pathname} ${label}`).toBe(401);
        expect(shape(reply), `${pathname} ${label}`).toEqual(
          shape(await without.send(pathname, headers)),
        );
      }
    }
    expect(server.reached).toEqual([]);
  });

  it("a header sent twice is refused, also when both lines hold the platform's token; a serve token sent twice is read as before", async () => {
    const server = await front(),
      without = await front({ env: {} });
    for (const lines of [
      [PLATFORM, PLATFORM],
      [PLATFORM, WRONG],
      [WRONG, PLATFORM],
      [PLATFORM, CUSTOMER],
    ]) {
      const reply = await server.send("/studio/v1/runs", {
        authorization: lines.map((token) => `Bearer ${token}`),
      });
      expect(reply.status).toBe(401);
      expect(JSON.parse(reply.body).error.code).toBe("invalid_token");
    }
    expect((await server.send("/assistants/x", { "x-api-key": [PLATFORM, PLATFORM] })).status).toBe(
      401,
    );
    expect(server.reached).toEqual([]);
    for (const lines of [
      [CUSTOMER, CUSTOMER],
      [CUSTOMER, WRONG],
    ]) {
      const headers = { authorization: lines.map((token) => `Bearer ${token}`) };
      expect((await server.send("/studio/v1/runs", headers)).status).toBe(
        (await without.send("/studio/v1/runs", headers)).status,
      );
    }
  });

  it("more header bytes than Node reads are its own 431; the server goes on", async () => {
    const server = await front();
    expect((await server.send("/studio/v1/runs", bearer("a".repeat(20_000)))).status).toBe(431);
    expect((await server.send("/studio/v1/runs", bearer(PLATFORM))).status).toBe(200);
  });

  it("an origin that is not allowed is refused before the token counts", async () => {
    const server = await front();
    expect(
      (
        await server.send("/studio/v1/runs", {
          ...bearer(PLATFORM),
          origin: "https://elsewhere.example",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await server.send("/studio/v1/runs", {
          ...bearer(PLATFORM),
          origin: "https://allowed.example",
        })
      ).status,
    ).toBe(200);
  });
});

describe("the platform's own token: x-api-key on the LangGraph routes", () => {
  it("counts exactly where the serve token's x-api-key does", async () => {
    const server = await front();
    const statusOf = async (headers: OutgoingHttpHeaders, pathname = "/threads/x") =>
      (await server.send(pathname, headers)).status;
    expect(await statusOf({ "x-api-key": PLATFORM })).toBe(
      await statusOf({ "x-api-key": CUSTOMER }),
    );
    expect(await statusOf({ "x-api-key": PLATFORM })).not.toBe(401);
    expect(await statusOf({ "x-api-key": PLATFORM, ...bearer(PLATFORM) })).not.toBe(401);
    expect(server.reached.map((call) => call.headers["x-omega-actor"])).toEqual([
      "service",
      "token",
      "service",
      "service",
    ]);
    // Two different accepted tokens on one request are still two callers: refused.
    for (const headers of [
      { "x-api-key": PLATFORM, ...bearer(CUSTOMER) },
      { "x-api-key": CUSTOMER, ...bearer(PLATFORM) },
      { "x-api-key": WRONG, ...bearer(PLATFORM) },
    ])
      expect(await statusOf(headers)).toBe(401);
    // Elsewhere x-api-key is no credential, for either token.
    for (const token of [CUSTOMER, PLATFORM])
      expect(await statusOf({ "x-api-key": token }, "/studio/v1/runs")).toBe(401);
  });
});

describe("the platform's own token: every protected route", () => {
  const fill = (template: string) => template.replace(/\{[^}]+\}/g, "x");
  const operations = Object.entries(
    studioOpenApiDocument({ mode: "serve" }).paths as Record<
      string,
      Record<string, { operationId: string }>
    >,
  ).flatMap(([template, methods]) =>
    Object.entries(methods)
      .filter(([method]) => ["get", "post", "put", "patch", "delete"].includes(method))
      .map(([method, { operationId }]) => ({
        name: operationId,
        method: method.toUpperCase(),
        pathname: fill(template),
      })),
  );
  const routes = [
    ...operations,
    ...LANGGRAPH_ROUTES.map((route) => ({
      name: `langgraph ${route.method} ${route.pattern}`,
      method: route.method,
      pathname: fill(route.pattern),
    })),
    ...["/mcp", "/a2a/x", "/metrics", "/deployment/stop", "/deployment/resume"].flatMap(
      (pathname) =>
        ["GET", "POST"].map((method) => ({ name: `${method} ${pathname}`, method, pathname })),
    ),
  ];

  it("answers the platform's token as it answers the serve token, and forwards the same request; without a token a protected route is a 401", async () => {
    const server = await front();
    expect(operations.length).toBeGreaterThan(150);
    let refused = 0;
    for (const { name, method, pathname } of routes) {
      const ask = async (headers: OutgoingHttpHeaders) => {
        server.reached.length = 0;
        const { status } = await server.send(
          pathname,
          headers,
          method,
          method === "GET" || method === "DELETE" ? undefined : "{}",
        );
        return { status, reached: server.reached.map((call) => call.line) };
      };
      const customer = await ask(bearer(CUSTOMER)),
        platform = await ask(bearer(PLATFORM)),
        nobody = await ask({}),
        wrong = await ask(bearer(WRONG));
      expect(platform, name).toEqual(customer);
      expect(platform.status, name).not.toBe(401);
      // A route open to anyone (the health and shared-run routes, LangGraph's /ok and /info) answers a stranger as it did.
      expect(wrong.status, name).toBe(nobody.status);
      if (nobody.status === 401) {
        refused += 1;
        expect([nobody.reached, wrong.reached], name).toEqual([[], []]);
      }
      expect(
        server.reached.some((call) => call.raw.includes(PLATFORM)),
        name,
      ).toBe(false);
    }
    expect(refused).toBeGreaterThan(routes.length - 12);
  }, 120_000);

  it("does not control a swarm: the hub's operator stays the serve token", async () => {
    const server = await front();
    const statusOf = async (token: string) =>
      (await server.send("/swarm/v1/swarms/x/hold", bearer(token), "POST", "{}")).status;
    expect(await statusOf(PLATFORM)).toBe(401);
    expect(await statusOf(CUSTOMER)).not.toBe(401);
  });
});

describe("the platform's own token: with a project's own sign-in", () => {
  const signIn = () =>
    vi.fn<Authenticate>(({ headers }) =>
      headers["x-omega-project-authorization"] === "Bearer alice"
        ? { kind: "user", id: "alice" }
        : null,
    );

  it("admits nobody by itself: authenticate decides, and is never handed the token", async () => {
    const authenticate = signIn(),
      handed: string[] = [];
    const server = await front({
      authenticate: (request) => {
        handed.push(JSON.stringify(request));
        return authenticate(request);
      },
    });
    const principalOf = async (headers: OutgoingHttpHeaders) => {
      const reply = await server.send("/project/x", headers);
      return reply.status === 200 ? JSON.parse(reply.body).principal : reply.status;
    };
    expect(await principalOf(bearer(PLATFORM))).toBe(401);
    expect(await principalOf({ ...bearer(PLATFORM), ...ALICE })).toEqual({
      kind: "user",
      id: "alice",
    });
    expect(
      await principalOf({ authorization: [`Bearer ${PLATFORM}`, `Bearer ${WRONG}`], ...ALICE }),
    ).toEqual({ kind: "user", id: "alice" });
    expect(await principalOf({ "x-api-key": PLATFORM, ...ALICE })).toEqual({
      kind: "user",
      id: "alice",
    });
    expect(await principalOf({ "x-api-key": PLATFORM })).toBe(401);
    expect(authenticate).toHaveBeenCalledTimes(5);
    expect(handed.join("\n")).not.toContain(PLATFORM);
    // The customer's token reaches the hook as before.
    expect(await principalOf(bearer(CUSTOMER))).toBe(401);
    expect(handed.at(-1)).toContain(CUSTOMER);
  });

  it("stands where the serve token stands: the platform credential beside it makes the call the service's, and the project's handlers decide it", async () => {
    const authenticate = signIn();
    const seen: unknown[] = [];
    const server = await front({
      authenticate,
      env: { ...WITH, [CREDENTIAL_ENV]: serveTokenDigest(CREDENTIAL) },
      auth: {
        "*": (request: ServeAuthRequest) => {
          seen.push(request.principal);
          return request.operationId === "listRuns"
            ? { allow: true }
            : { allow: false, status: 403, reason: "no" };
        },
      },
    });
    for (const token of [CUSTOMER, PLATFORM]) {
      seen.length = 0;
      expect(
        (await server.send("/studio/v1/runs", { ...bearer(token), ...credential })).status,
      ).toBe(200);
      expect(
        (await server.send("/studio/v1/threads", { ...bearer(token), ...credential })).status,
      ).toBe(403);
      expect(seen.every((principal) => (principal as { kind: string }).kind === "service")).toBe(
        true,
      );
      // Less than both, or a user credential beside them, is the fixed 401 and the hook is not asked.
      for (const headers of [
        { ...bearer(token), ...credential, ...ALICE },
        { ...bearer(token), "x-omega-platform-authorization": `Bearer ${WRONG}` },
        { "x-api-key": token, ...credential },
        { authorization: [`Bearer ${token}`, `Bearer ${token}`], ...credential },
        { ...bearer(token), "x-omega-project-authorization": "" },
      ]) {
        expect(
          (await server.send("/threads/x", headers)).status,
          JSON.stringify(Object.keys(headers)),
        ).toBe(401);
      }
    }
    expect((await server.send("/studio/v1/runs", credential)).status).toBe(401);
    expect(authenticate).not.toHaveBeenCalled();
  });
});

describe("the platform's own token: it goes no further than the check", () => {
  it("is removed from every header list a route is handed, and is in no request to Studio and no output", async () => {
    const written: string[] = [];
    for (const stream of [process.stdout, process.stderr])
      vi.spyOn(stream, "write").mockImplementation(((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      }) as typeof stream.write);
    const server = await front();
    const reply = await server.send("/project/x", {
      ...bearer(PLATFORM),
      "x-api-key": PLATFORM,
      "x-other": "kept",
    });
    expect(reply.status).toBe(200);
    expect(reply.body).not.toContain(PLATFORM);
    expect(JSON.parse(reply.body).headers["x-other"]).toBe("kept");
    await server.send("/studio/v1/runs", bearer(PLATFORM));
    await server.send("/threads/x", { "x-api-key": PLATFORM });
    expect(server.reached).toHaveLength(2);
    expect(server.reached.map((call) => call.raw).join("\n")).not.toContain(PLATFORM);
    vi.restoreAllMocks();
    expect(written.join("")).not.toContain(PLATFORM);
  });

  it("leaves the worker no digest, whatever case the variable's name has", () => {
    expect(
      withoutServerToken({ ...WITH, [DIGEST_ENV.toLowerCase()]: PLATFORM_DIGEST, KEEP: "1" }),
    ).toEqual({ KEEP: "1" });
  });
});

describe("the platform's own token: starting", () => {
  const MALFORMED = `${DIGEST_ENV} must be sha256:<64 hex digits>, the digest of the platform's own token. Make one with omega serve token --file <path>, or remove the variable.`;
  const EQUAL = `${DIGEST_ENV} must differ from every other credential digest this server holds. Give the platform a token of its own, or remove the variable.`;
  const hex = PLATFORM_DIGEST.slice("sha256:".length);

  it("refuses an empty or malformed digest with what to do, naming no value", async () => {
    for (const value of [
      "",
      "  ",
      PLATFORM,
      hex,
      `sha256:${hex}0`,
      `sha256:${hex.slice(1)}`,
      `md5:${hex}`,
      `${PLATFORM_DIGEST},${serveTokenDigest(WRONG)}`,
    ])
      expect(await startError({ [DIGEST_ENV]: value }), JSON.stringify(value)).toBe(MALFORMED);
  });

  it("refuses a digest that is the serve token's or the platform credential's, in any letter case", async () => {
    const upper = (digest: string) => ` sha256:${digest.slice("sha256:".length).toUpperCase()} `;
    for (const value of [serveTokenDigest(CUSTOMER), upper(serveTokenDigest(CUSTOMER))])
      expect(await startError({ [DIGEST_ENV]: value })).toBe(EQUAL);
    for (const value of [PLATFORM_DIGEST, upper(PLATFORM_DIGEST)]) {
      expect(await startError({ [DIGEST_ENV]: value, [CREDENTIAL_ENV]: PLATFORM_DIGEST })).toBe(
        EQUAL,
      );
      expect(
        await startError({ [DIGEST_ENV]: value }, { platformCredentialDigest: PLATFORM_DIGEST }),
      ).toBe(EQUAL);
    }
  });

  it("takes a digest in any letter case with blanks around it, and no variable at all", async () => {
    expect(await startError({})).toBeUndefined();
    const server = await front({ env: { [DIGEST_ENV]: ` sha256:${hex.toUpperCase()}\n` } });
    expect((await server.send("/studio/v1/runs", bearer(PLATFORM))).status).toBe(200);
  });
});

// ---- the real agent server ---------------------------------------------------------------------------------------------

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const FAKE_BRIDGE = fileURLToPath(
  new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url),
);
const ENTRIES = [
  {
    id: "graph",
    label: "Graph",
    framework: "langgraph",
    state: "native",
    streams: ["message"],
    interrupts: true,
  },
];

describe("the real omega serve with the platform's own token", () => {
  let server: AgentServerHandle,
    dir = "";
  beforeAll(async () => {
    await mkdir(SCRATCH, { recursive: true });
    dir = await mkdtemp(path.join(SCRATCH, "serve-platform-token-"));
    await writeFile(path.join(dir, "agent.mjs"), readFileSync(FAKE_BRIDGE, "utf8"));
    await writeFile(
      path.join(dir, "omega.studio.json"),
      JSON.stringify({
        entries: [],
        bridge: { command: [process.execPath, "agent.mjs", "--entries", JSON.stringify(ENTRIES)] },
      }),
    );
    // Both as digests, as a platform gives them to a container.
    server = await startAgentServer({
      projectPath: dir,
      port: 0,
      token: serveTokenDigest(CUSTOMER),
      storePath: path.join(dir, "runs.sqlite"),
      env: { ...process.env, ...WITH, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "" },
    });
  }, 120_000);
  afterAll(async () => {
    await server?.close();
    if (dir !== "") await rm(dir, { recursive: true, force: true });
  });

  const json = async (
    method: string,
    pathname: string,
    headers: Record<string, string>,
    body?: unknown,
  ) => {
    const response = await fetch(server.url + pathname, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      value: (() => {
        try {
          return JSON.parse(text) as Record<string, any>;
        } catch {
          return {};
        }
      })(),
    };
  };

  it("lists the words of the image's label for a caller with a token, set or not, and tells nobody else", async () => {
    const without = await startAgentServer({
      projectPath: dir,
      port: 0,
      token: serveTokenDigest(CUSTOMER),
      storePath: path.join(dir, "without.sqlite"),
      env: { ...process.env, [DIGEST_ENV]: undefined, OMEGA_RUN_SOURCE: "check" },
    });
    cleanups.push(() => without.close());
    const info = async (url: string, token: string) =>
      JSON.parse((await send(url, "/studio/v1/info", bearer(token))).body) as {
        capabilities: string[];
      };
    const listed = (await info(server.url, CUSTOMER)).capabilities;
    expect(listed).toEqual(expect.arrayContaining([...RUNTIME_CAPABILITIES]));
    expect((await info(server.url, PLATFORM)).capabilities).toEqual(listed);
    expect((await info(without.url, CUSTOMER)).capabilities).toEqual(listed);
    for (const { url } of [server, without]) {
      expect((await send(url, "/studio/v1/info")).status).toBe(401);
      for (const pathname of ["/health", "/studio/v1/info", "/info", "/ok"])
        expect((await send(url, pathname)).body, pathname).not.toMatch(/capabilities|platform/i);
      expect(Object.keys(JSON.parse((await send(url, "/health")).body))).toEqual([
        "status",
        "worker",
        "deployment",
        "tool_journal",
        "stopped",
      ]);
    }
  }, 60_000);
  it("both tokens start runs and read each other's; the receipts tell them apart", async () => {
    for (const token of [CUSTOMER, PLATFORM])
      expect(
        (await json("POST", "/studio/v1/runs", bearer(token), { entry: "graph", input: "hello" }))
          .status,
      ).toBeLessThan(300);
    for (const token of [CUSTOMER, PLATFORM])
      expect(
        (await json("GET", "/studio/v1/runs", bearer(token))).value.runs.length,
      ).toBeGreaterThanOrEqual(2);
    const { value } = await json("GET", "/studio/v1/receipts", bearer(CUSTOMER));
    expect(
      new Set((value.receipts as Array<{ actor: string }>).map((receipt) => receipt.actor)),
    ).toEqual(new Set(["token", "service"]));
    expect((await json("GET", "/studio/v1/runs", bearer(WRONG))).status).toBe(401);
  }, 60_000);

  it("creates, lists and deletes a schedule", async () => {
    const created = await json(
      "POST",
      "/studio/v1/crons",
      { ...bearer(PLATFORM), "idempotency-key": "platform-1" },
      { entry: "graph", schedule: "0 0 1 1 *", input: "hello" },
    );
    expect(created.status, JSON.stringify(created.value)).toBeLessThan(300);
    expect((await json("GET", "/studio/v1/crons", bearer(PLATFORM))).status).toBe(200);
    expect((await json("GET", "/studio/v1/crons", bearer(WRONG))).status).toBe(401);
    expect(
      (
        await json(
          "DELETE",
          `/studio/v1/crons/${created.value.cron?.id ?? created.value.id}`,
          bearer(PLATFORM),
        )
      ).status,
    ).toBeLessThan(300);
  }, 60_000);

  it("reads an event stream; a wrong token is refused before one opens", async () => {
    const thread = (await json("POST", "/threads", { "x-api-key": PLATFORM }, {})).value
      .thread_id as string;
    for (const headers of [bearer(PLATFORM), { "x-api-key": PLATFORM }] as Array<
      Record<string, string>
    >) {
      const response = await fetch(`${server.url}/threads/${thread}/runs/stream`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ assistant_id: "graph", input: "hello", stream_mode: ["values"] }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      expect(await response.text()).toContain("event: values");
    }
    for (const headers of [bearer(WRONG), { "x-api-key": WRONG }, {}] as Array<
      Record<string, string>
    >) {
      const response = await fetch(`${server.url}/threads/${thread}/stream/events`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ channels: ["lifecycle"] }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("content-type")).toContain("application/json");
      await response.text();
    }
  }, 60_000);

  // An older Node.js than this transport needs takes no upgrade at all, whoever asks.
  it.runIf(SERVES_THREAD_STREAM_SOCKETS)(
    "opens a WebSocket and runs commands on it with either header; a wrong or missing token closes it with 4401",
    async () => {
      const thread = (await json("POST", "/threads", { "x-api-key": PLATFORM }, {})).value
        .thread_id as string;
      const open = (headers: Record<string, string>) =>
        new WebSocket(`${server.url.replace(/^http/, "ws")}/threads/${thread}/stream/events`, {
          headers,
        } as unknown as string[]);
      for (const headers of [bearer(PLATFORM), { "x-api-key": PLATFORM }] as Array<
        Record<string, string>
      >) {
        const socket = open(headers);
        const answer = new Promise<Record<string, any>>((resolve, reject) => {
          socket.addEventListener("message", (message) => {
            const frame = JSON.parse(String(message.data)) as Record<string, any>;
            if (frame.id === 2) resolve(frame);
          });
          socket.addEventListener("close", (event) => reject(new Error(`closed ${event.code}`)));
        });
        socket.addEventListener("open", () => {
          socket.send(
            JSON.stringify({
              id: 1,
              method: "subscription.subscribe",
              params: { channels: ["lifecycle"] },
            }),
          );
          socket.send(
            JSON.stringify({
              id: 2,
              method: "run.start",
              params: { assistant_id: "graph", input: "hello" },
            }),
          );
        });
        expect(await answer).toMatchObject({ type: "success", id: 2 });
        socket.close();
      }
      for (const headers of [
        bearer(WRONG),
        { "x-api-key": WRONG },
        bearer(PLATFORM + "a".repeat(8_000)),
        {},
      ] as Array<Record<string, string>>) {
        const socket = open(headers);
        socket.addEventListener("open", () =>
          socket.send(
            JSON.stringify({
              id: 1,
              method: "run.start",
              params: { assistant_id: "graph", input: "hello" },
            }),
          ),
        );
        expect(
          await new Promise((resolve) =>
            socket.addEventListener("close", (event) => resolve(event.code)),
          ),
        ).toBe(4401);
      }
    },
    60_000,
  );
});
