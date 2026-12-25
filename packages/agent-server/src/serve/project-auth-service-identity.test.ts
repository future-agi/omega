// The platform's service identity on a project-auth deployment (fi-security GAP16 ruling r2). The serve bearer proves only
// that a request came through the platform endpoint and grants no principal by itself; `{ kind: "service" }` needs that
// bearer plus the EE-held platform credential in x-omega-platform-authorization, matched against a configured digest.
// RED-* rows fail on the base (no platform credential exists there); RULING-* and CONTROL-* rows hold on the base and pin
// the behaviour the ruling keeps. Real HTTP through the front server, a recording Studio upstream and synthetic
// credentials only; no Docker or external services.
import { createServer, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "./front-server.js";
import { withoutServerToken } from "./agent-server.js";
import type { ServeAuthRequest } from "./auth/actions.js";
import { SERVE_MOUNTS } from "./mounts/index.js";
import type { ServeMount } from "./mounts/types.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

// Structural types keep every row executable on the base, whose principal union has no "service" kind.
type User = { readonly kind: "user"; readonly id: string };
type Authenticate = (request: { readonly method: string; readonly pathname: string; readonly headers: Readonly<IncomingHttpHeaders> }) => User | null | undefined;
type Seen = { readonly operationId: string; readonly principal: unknown };
type Reply = { readonly status: number; readonly headers: IncomingHttpHeaders; readonly body: string };

const DIGEST_ENV = "OMEGA_PLATFORM_CREDENTIAL_DIGEST";
const TOKEN = "synthetic-gap16-serve-token-000000000000000000000";
const ROTATED_OUT = "synthetic-gap16-old-serve-token-0000000000000000";
const PRIVATE_TOKEN = "synthetic-gap16-private-studio-token-00000000000";
const PLATFORM = "synthetic-gap16-platform-credential-0000000000000";
const OTHER_PLATFORM = "synthetic-gap16-other-platform-credential-000000";
const PLATFORM_DIGEST = serveTokenDigest(PLATFORM);
const USER_CREDENTIAL = "Bearer synthetic-gap16-user-credential-alice";
const bearer = { authorization: `Bearer ${TOKEN}` };
const platform = { "x-omega-platform-authorization": `Bearer ${PLATFORM}` };
const NO_IDENTITY = { error: { code: "unauthorized", message: "No valid project identity. Keep the bearer token and send a valid user credential in x-omega-project-authorization; if you sent one, check that the project's authenticate hook accepts it.", details: { expects: "project_identity" } } };
const OVERSIZE = `Bearer ${"a".repeat(8200)}`;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** A project whose authenticate admits every request: any 401 below can only come from the front's own rules. */
const admitsEveryone = () => vi.fn<Authenticate>(() => ({ kind: "user", id: "anyone" }));
/** A project whose authenticate knows only the user credential in x-omega-project-authorization. */
const knowsAlice = () => vi.fn<Authenticate>(({ headers }) => headers["x-omega-project-authorization"] === USER_CREDENTIAL ? { kind: "user", id: "alice" } : null);

/** A project route on a token-access mount: answers the principal and the credential headers it was handed. */
const projectRoute: ServeMount = {
  name: "fixture-project-route", matches: ({ pathname }) => pathname.startsWith("/project/"), access: () => "token",
  handle: (context) => {
    context.req.resume();
    const headers = context.req.headers;
    context.sendJson(200, { principal: context.principal ?? null, project: headers["x-omega-project-authorization"] ?? null,
      platform: headers["x-omega-platform-authorization"] ?? null,
      raw: context.req.rawHeaders.filter((_, index) => index % 2 === 0).map(name => name.toLowerCase()) });
  }
};

interface FrontFixture {
  readonly authenticate?: Authenticate;
  readonly auth?: FrontServerOptions["auth"];
  /** The platform digest option: PLATFORM's by default, null for none. */
  readonly digest?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly token?: string;
  /** Mounts tried before the project route and the index. */
  readonly mounts?: readonly ServeMount[];
  /** A stand-in for the dispatch verifier configureDispatch binds. */
  readonly dispatch?: unknown;
}

function baseOptions(fixture: FrontFixture, upstreamPort: number, seen: Seen[], healthActivity: boolean[]) {
  const digest = fixture.digest === undefined ? PLATFORM_DIGEST : fixture.digest;
  return {
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(fixture.token ?? TOKEN),
    upstream: { host: "127.0.0.1", port: upstreamPort, token: PRIVATE_TOKEN },
    origins: new ServeOriginPolicy(["https://allowed.example"]), studioPage: false,
    health: (request?: { readonly activity?: boolean }) => {
      healthActivity.push(request?.activity === true);
      return { status: 200, body: { status: "ok", worker: "ready", deployment: null } };
    },
    draining: () => false,
    // The ambient environment never configures a digest here; a row that wants the variable passes it.
    env: fixture.env ?? {},
    auth: fixture.auth ?? { "*": (request: ServeAuthRequest) => { seen.push({ operationId: request.operationId, principal: request.principal }); return { allow: true }; } },
    mounts: [...(fixture.mounts ?? []), projectRoute, ...SERVE_MOUNTS],
    ...(fixture.dispatch === undefined ? {} : { dispatch: fixture.dispatch }),
    ...(fixture.authenticate === undefined ? {} : { authenticate: fixture.authenticate }),
    ...(digest === null ? {} : { platformCredentialDigest: digest })
  } as unknown as FrontServerOptions;
}

async function front(fixture: FrontFixture = {}) {
  const upstreamCalls: Array<{ path: string; headers: IncomingHttpHeaders; raw: string[] }> = [];
  const upstream = createServer((req, res) => {
    upstreamCalls.push({ path: req.url!, headers: req.headers, raw: [...req.rawHeaders] });
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const seen: Seen[] = [];
  const healthActivity: boolean[] = [];
  const server = await startFrontServer(baseOptions(fixture, (upstream.address() as AddressInfo).port, seen, healthActivity));
  cleanups.push(() => server.close(100));
  const url = `http://127.0.0.1:${server.port}`;
  return { url, upstreamCalls, seen, healthActivity, send: (path: string, headers: OutgoingHttpHeaders = {}, method = "GET", body?: string) => send(url, path, headers, method, body) };
}

/** node:http, so a duplicated header goes out as two header lines (fetch folds them into one). */
function send(url: string, path: string, headers: OutgoingHttpHeaders, method: string, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url + path, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }) } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}

/** Whether the front starts with these options; a server that does start is closed after the row. */
async function startError(options: Partial<FrontServerOptions> & { platformCredentialDigest?: string }): Promise<Error | undefined> {
  try {
    const server = await startFrontServer({ ...baseOptions({ digest: null }, 9, [], []), ...options } as unknown as FrontServerOptions);
    cleanups.push(() => server.close(100));
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

/** The parts of a 401 that must not tell the refusing branches apart. */
const shape = (reply: Reply) => ({ status: reply.status, body: reply.body, type: reply.headers["content-type"], challenge: reply.headers["www-authenticate"],
  cache: reply.headers["cache-control"], sniff: reply.headers["x-content-type-options"], length: reply.headers["content-length"] });

describe("GAP16 r2: the platform credential is the only way to the service identity", () => {
  it("RED-1 serve bearer + valid platform credential is { kind: 'service' }, decided by the project's handlers, without calling authenticate", async () => {
    const authenticate = admitsEveryone();
    const server = await front({ authenticate });
    for (const pathname of ["/studio/v1/runs", "/studio/v1/info"]) {
      expect((await server.send(pathname, { ...bearer, ...platform })).status, pathname).toBe(200);
    }
    expect(authenticate).not.toHaveBeenCalled();
    // The info read is also decided as each ability its answer reports (info.caller.may), by the same handlers and the same principal.
    // A run list also asks the caller's projects read decision (listProjects), the scope its items name tracing projects within.
    expect(server.seen.slice(0, 3)).toEqual([
      { operationId: "listRuns", principal: { kind: "service" } },
      { operationId: "listProjects", principal: { kind: "service" } },
      { operationId: "getInfo", principal: { kind: "service" } }
    ]);
    // Every ability info.caller.may lists: a run's Share also asks the run read, a review claim the projects read, and the keyed store's write its delete.
    expect(server.seen.slice(3).map(item => item.operationId)).toEqual(["createThreadRun", "createPreset", "createPresetVersion", "deletePreset", "stopDeployment", "startDeploy", "createThread", "deleteThread", "deleteRun", "getNodeSource",
      "updateThread", "createRunBatch", "createCron", "updateCron", "deleteCron", "createProject", "updateProject", "deleteProject", "createAnnotationQueue", "deleteAnnotationQueue",
      "addAnnotationQueueItems", "claimAnnotationQueueItem", "createEvaluator", "deleteEvaluator", "addDatasetRow", "deleteDataset", "startExperiment", "shareRun", "addRunFeedback",
      "putStoreItem", "createRunMemory", "tryRunCall", "addTeamMember", "listProjects", "shareRun", "deleteStoreItem"]);
    expect(server.seen.slice(3).every(item => (item.principal as { kind: string }).kind === "service")).toBe(true);
    // Studio gets its own token and the service's own receipt actor: not the operator's "token" or a user's.
    expect(server.upstreamCalls.map(call => [call.headers.authorization, call.headers["x-omega-actor"]]))
      .toEqual([[`Bearer ${PRIVATE_TOKEN}`, "service"], [`Bearer ${PRIVATE_TOKEN}`, "service"]]);
  });

  it("RED-2 serve bearer + wrong platform credential is the no-identity 401", async () => {
    const authenticate = admitsEveryone();
    const server = await front({ authenticate });
    const reply = await server.send("/studio/v1/runs", { ...bearer, "x-omega-platform-authorization": `Bearer ${OTHER_PLATFORM}` });
    expect(reply.status).toBe(401);
    expect(JSON.parse(reply.body)).toEqual(NO_IDENTITY);
    expect(authenticate).not.toHaveBeenCalled();
    expect(server.upstreamCalls).toEqual([]);
  });

  it("RED-3 platform credential without the serve bearer is the no-identity 401", async () => {
    const authenticate = admitsEveryone();
    const server = await front({ authenticate });
    for (const headers of [platform, { ...platform, authorization: `Bearer ${TOKEN}x` }, { ...platform, authorization: `Bearer ${PLATFORM}` }, { ...platform, authorization: [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`] }]) {
      const reply = await server.send("/studio/v1/runs", headers);
      expect(reply.status, JSON.stringify(Object.keys(headers))).toBe(401);
      expect(JSON.parse(reply.body)).toEqual(NO_IDENTITY);
    }
    expect(authenticate).not.toHaveBeenCalled();
    expect(server.seen).toEqual([]);
  });

  it("RED-4 a serve token from before a rotation, with the platform credential, is the no-identity 401", async () => {
    const authenticate = admitsEveryone();
    // The deployment now runs with TOKEN; ROTATED_OUT was its serve token before the rotation.
    const server = await front({ authenticate });
    const reply = await server.send("/studio/v1/runs", { authorization: `Bearer ${ROTATED_OUT}`, ...platform });
    expect(reply.status).toBe(401);
    expect(JSON.parse(reply.body)).toEqual(NO_IDENTITY);
    expect(authenticate).not.toHaveBeenCalled();
    // Control on the same server: the current token with the same credential is the service.
    expect((await server.send("/studio/v1/runs", { ...bearer, ...platform })).status).toBe(200);
    expect(server.seen).toEqual([{ operationId: "listRuns", principal: { kind: "service" } }, { operationId: "listProjects", principal: { kind: "service" } }]);
  });

  it("RED-5 a LangGraph x-api-key holding the serve token is not service, with or without the platform credential", async () => {
    const authenticate = admitsEveryone();
    const server = await front({ authenticate });
    const refused = await server.send("/assistants/search", { "x-api-key": TOKEN, ...platform }, "POST", "{}");
    expect(refused.status).toBe(401);
    expect(JSON.parse(refused.body)).toEqual({ detail: "Unauthorized" });
    expect(refused.body).not.toContain(TOKEN);
    expect(authenticate).not.toHaveBeenCalled();
    // Without the platform header the key goes to the project's authenticate, as on the base: a user, never the service.
    await server.send("/assistants/search", { "x-api-key": TOKEN }, "POST", "{}");
    expect(authenticate).toHaveBeenCalledOnce();
    expect(server.seen.map(item => item.principal)).not.toContainEqual({ kind: "service" });
    expect(server.seen.length).toBeGreaterThan(0);
  });

  it("RED-6 the platform credential next to x-omega-project-authorization is the no-identity 401", async () => {
    const authenticate = admitsEveryone();
    const server = await front({ authenticate });
    const reply = await server.send("/studio/v1/runs", { ...bearer, ...platform, "x-omega-project-authorization": USER_CREDENTIAL });
    expect(reply.status).toBe(401);
    expect(JSON.parse(reply.body)).toEqual(NO_IDENTITY);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("RED-7 a platform credential on a deployment with no platform digest configured is the no-identity 401", async () => {
    const authenticate = admitsEveryone();
    const server = await front({ authenticate, digest: null });
    const reply = await server.send("/studio/v1/runs", { ...bearer, ...platform });
    expect(reply.status).toBe(401);
    expect(JSON.parse(reply.body)).toEqual(NO_IDENTITY);
    expect(authenticate).not.toHaveBeenCalled();
    // Control on the same server: without the platform header, authenticate decides as before.
    expect((await server.send("/studio/v1/runs", bearer)).status).toBe(200);
    expect(server.seen).toEqual([{ operationId: "listRuns", principal: { kind: "user", id: "anyone" } }, { operationId: "listProjects", principal: { kind: "user", id: "anyone" } }]);
  });

  it("RED-8 a duplicated, empty, oversize or control-character platform header is the no-identity 401", async () => {
    const authenticate = admitsEveryone();
    const server = await front({ authenticate });
    for (const value of [[`Bearer ${PLATFORM}`, `Bearer ${PLATFORM}`], [`Bearer ${PLATFORM}`, `Bearer ${OTHER_PLATFORM}`], "", OVERSIZE, `Bearer ${PLATFORM}\tx`, PLATFORM]) {
      const reply = await server.send("/studio/v1/runs", { ...bearer, "x-omega-platform-authorization": value });
      expect(reply.status, String(value).slice(0, 20)).toBe(401);
      expect(JSON.parse(reply.body)).toEqual(NO_IDENTITY);
    }
    expect(authenticate).not.toHaveBeenCalled();
    expect(server.upstreamCalls).toEqual([]);
  });

  it("RED-9 next to the serve bearer, a duplicated, empty, oversize or control-character x-omega-project-authorization is the no-identity 401", async () => {
    const authenticate = admitsEveryone();
    const server = await front({ authenticate });
    const malformed = [[USER_CREDENTIAL, USER_CREDENTIAL], "", OVERSIZE, "Bearer ali\tce"];
    for (const value of malformed) {
      const reply = await server.send("/studio/v1/runs", { ...bearer, "x-omega-project-authorization": value });
      expect(reply.status, String(value).slice(0, 20)).toBe(401);
      expect(JSON.parse(reply.body)).toEqual(NO_IDENTITY);
    }
    expect(authenticate).not.toHaveBeenCalled();
    // Without the serve bearer the same headers go to authenticate, as on the base (ruling item 5).
    for (const value of malformed) expect((await server.send("/studio/v1/runs", { "x-omega-project-authorization": value })).status).toBe(200);
    expect(authenticate).toHaveBeenCalledTimes(malformed.length);
    // A well-formed project header next to the serve bearer goes to authenticate too.
    expect((await server.send("/studio/v1/runs", { ...bearer, "x-omega-project-authorization": USER_CREDENTIAL })).status).toBe(200);
    expect(authenticate).toHaveBeenCalledTimes(malformed.length + 1);
  });

  it("RED-10 a project authorize handler can refuse the service identity", async () => {
    const authenticate = knowsAlice();
    const asked: unknown[] = [];
    const server = await front({ authenticate, auth: { "*": (request: ServeAuthRequest) => {
      asked.push(request.principal);
      return (request.principal as { kind: string }).kind === "service"
        ? { allow: false, status: 403, reason: "This project refuses the platform." } : { allow: true };
    } } });
    const refused = await server.send("/studio/v1/runs", { ...bearer, ...platform });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body)).toEqual({ error: { code: "forbidden", message: "This project refuses the platform." } });
    expect(server.upstreamCalls).toEqual([]);
    // The same policy admits a user, so the refusal is the handler's decision about the service identity.
    expect((await server.send("/studio/v1/runs", { ...bearer, "x-omega-project-authorization": USER_CREDENTIAL })).status).toBe(200);
    // The refused run list asks nothing more; the allowed one also asks the caller's projects read decision (listProjects).
    expect(asked).toEqual([{ kind: "service" }, { kind: "user", id: "alice" }, { kind: "user", id: "alice" }]);
    expect(authenticate).toHaveBeenCalledOnce();
  });

  it("records listRuns for the refused service and listRuns then listProjects for Alice", async () => {
    const asked: Seen[] = [];
    const server = await front({ authenticate: knowsAlice(), auth: { "*": (request: ServeAuthRequest) => {
      asked.push({ operationId: request.operationId, principal: request.principal });
      return request.principal?.kind === "service" ? { allow: false, status: 403 } : { allow: true };
    } } });

    expect((await server.send("/studio/v1/runs", { ...bearer, ...platform })).status).toBe(403);
    expect((await server.send("/studio/v1/runs", { ...bearer, "x-omega-project-authorization": USER_CREDENTIAL })).status).toBe(200);
    expect(asked).toEqual([
      { operationId: "listRuns", principal: { kind: "service" } },
      { operationId: "listRuns", principal: { kind: "user", id: "alice" } },
      { operationId: "listProjects", principal: { kind: "user", id: "alice" } }
    ]);
  });

  it("RED-11 every refusing branch answers the same no-identity 401, byte for byte", async () => {
    const reference = await front({ authenticate: knowsAlice() });
    const expected = shape(await reference.send("/studio/v1/runs"));
    expect(expected.status).toBe(401);
    const server = await front({ authenticate: admitsEveryone() });
    const unconfigured = await front({ authenticate: admitsEveryone(), digest: null });
    const replies = [
      await server.send("/studio/v1/runs", { ...bearer, "x-omega-platform-authorization": `Bearer ${OTHER_PLATFORM}` }),
      await server.send("/studio/v1/runs", platform),
      await server.send("/studio/v1/runs", { authorization: `Bearer ${ROTATED_OUT}`, ...platform }),
      await server.send("/studio/v1/runs", { ...bearer, ...platform, "x-omega-project-authorization": USER_CREDENTIAL }),
      await server.send("/studio/v1/runs", { ...bearer, "x-omega-platform-authorization": [`Bearer ${PLATFORM}`, `Bearer ${PLATFORM}`] }),
      await server.send("/studio/v1/runs", { ...bearer, "x-omega-platform-authorization": "" }),
      await server.send("/studio/v1/runs", { ...bearer, "x-omega-project-authorization": [USER_CREDENTIAL, USER_CREDENTIAL] }),
      await unconfigured.send("/studio/v1/runs", { ...bearer, ...platform }),
      // Ruling items 3 and 4 on the project's own refusal: the same bytes.
      await reference.send("/studio/v1/runs", bearer),
      await reference.send("/studio/v1/runs", { ...bearer, "x-omega-project-authorization": "Bearer someone-else" })
    ];
    for (const [index, reply] of replies.entries()) expect(shape(reply), `branch ${index}`).toEqual(expected);
  });

  it("RED-12 the platform credential reaches no mount, Studio or project route, and neither credential is logged or echoed", async () => {
    const lines: string[] = [];
    const capture = (...parts: unknown[]) => { lines.push(parts.map(part => typeof part === "string" ? part : part instanceof Uint8Array ? Buffer.from(part).toString("utf8") : JSON.stringify(part) ?? String(part)).join(" ")); };
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation(capture);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { capture(chunk); return true; }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { capture(chunk); return true; }) as typeof process.stderr.write);
    const server = await front({ authenticate: admitsEveryone() });
    const plain = await front();
    const service = { ...bearer, ...platform };
    const replies = [
      await server.send("/studio/v1/runs", service),
      await server.send("/project/whoami", service),
      await server.send("/studio/v1/runs", { ...bearer, "x-omega-platform-authorization": `Bearer ${OTHER_PLATFORM}` }),
      await server.send("/health", service),
      // Without project auth the header has no effect on admission, and it still goes no further than the front.
      await plain.send("/studio/v1/runs", service),
      await plain.send("/project/whoami", service)
    ];
    expect(replies.map(reply => reply.status)).toEqual([200, 200, 401, 200, 200, 200]);
    const routeSaw = JSON.parse(replies[1]!.body) as { principal: unknown; platform: unknown; raw: string[] };
    expect(routeSaw.principal).toEqual({ kind: "service" });
    expect(routeSaw.platform).toBeNull();
    expect(routeSaw.raw).not.toContain("x-omega-platform-authorization");
    const plainSaw = JSON.parse(replies[5]!.body) as { principal: unknown; platform: unknown; raw: string[] };
    expect(plainSaw.principal).toEqual({ kind: "token" });
    expect(plainSaw.platform).toBeNull();
    expect(plainSaw.raw).not.toContain("x-omega-platform-authorization");
    for (const call of [...server.upstreamCalls, ...plain.upstreamCalls]) {
      expect(Object.keys(call.headers)).not.toContain("x-omega-platform-authorization");
      expect(JSON.stringify(call)).not.toContain(PLATFORM);
      expect(JSON.stringify(call)).not.toContain(TOKEN);
    }
    expect(server.upstreamCalls).toHaveLength(1);
    expect(plain.upstreamCalls).toHaveLength(1);
    for (const reply of replies) {
      expect(JSON.stringify(reply)).not.toContain(PLATFORM);
      expect(JSON.stringify(reply)).not.toContain(TOKEN);
    }
    for (const line of lines) {
      expect(line).not.toContain(PLATFORM);
      expect(line).not.toContain(TOKEN);
    }
  });

  it("RED-13 OMEGA_PLATFORM_CREDENTIAL_DIGEST configures the platform digest when the option is not given", async () => {
    const authenticate = admitsEveryone();
    const server = await front({ authenticate, digest: null, env: { [DIGEST_ENV]: PLATFORM_DIGEST.toUpperCase().replace("SHA256:", "sha256:") } });
    expect((await server.send("/studio/v1/runs", { ...bearer, ...platform })).status).toBe(200);
    expect(server.seen).toEqual([{ operationId: "listRuns", principal: { kind: "service" } }, { operationId: "listProjects", principal: { kind: "service" } }]);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("RED-14 an invalid platform digest refuses to start without echoing the value", async () => {
    for (const options of [
      { env: { [DIGEST_ENV]: "sha256:not-a-digest-synthetic" } },
      { platformCredentialDigest: "md5:0123456789abcdef0123456789abcdef" }
    ]) {
      const error = await startError(options);
      expect(error, JSON.stringify(options).slice(0, 40)).toBeInstanceOf(Error);
      expect(error!.message).toContain(DIGEST_ENV);
      expect(error!.message).not.toContain("not-a-digest-synthetic");
      expect(error!.message).not.toContain("0123456789abcdef");
    }
    // An empty value configures no digest: the server starts.
    expect(await startError({ env: { [DIGEST_ENV]: "" } })).toBeUndefined();
  });

  it("RED-15 the project's worker environment does not inherit OMEGA_PLATFORM_CREDENTIAL_DIGEST", () => {
    expect(withoutServerToken({ [DIGEST_ENV]: PLATFORM_DIGEST, KEEP_ME: "1" })).toEqual({ KEEP_ME: "1" });
  });

  it("RED-16 the service identity keeps its Idempotency-Key as sent, like the token identity", async () => {
    const server = await front({ authenticate: admitsEveryone() });
    expect((await server.send("/studio/v1/runs", { ...bearer, ...platform, "idempotency-key": "retry-one" })).status).toBe(200);
    expect(server.upstreamCalls[0]!.headers["idempotency-key"]).toBe("retry-one");
    expect(server.upstreamCalls[0]!.headers["x-omega-serve-scoped-key"]).toBeUndefined();
  });

  it("RED-17 a project authenticate returning a service: id, in any letter case after trimming, is the no-identity 401 (ruling item 7)", async () => {
    for (const id of ["service:", " Service:ops "]) {
      const authenticate = vi.fn<Authenticate>(() => ({ kind: "user", id }));
      const server = await front({ authenticate });
      for (const headers of [{}, bearer, { ...bearer, "x-omega-project-authorization": USER_CREDENTIAL }]) {
        const reply = await server.send("/project/whoami", headers);
        expect(reply.status, JSON.stringify(id)).toBe(401);
        expect(JSON.parse(reply.body)).toEqual(NO_IDENTITY);
      }
      expect(authenticate).toHaveBeenCalledTimes(3);
    }
    // Control: an id that only resembles the prefix is still a user.
    const server = await front({ authenticate: vi.fn<Authenticate>(() => ({ kind: "user", id: "service-desk" })) });
    const admitted = await server.send("/project/whoami", bearer);
    expect(admitted.status).toBe(200);
    expect((JSON.parse(admitted.body) as { principal: unknown }).principal).toEqual({ kind: "user", id: "service-desk" });
  });
});

describe("GAP16 r2: what the ruling keeps (these hold on the base and on r2)", () => {
  it("RULING-1 serve bearer + x-omega-project-authorization is the project's user, forwarded unchanged", async () => {
    const authenticate = knowsAlice();
    const server = await front({ authenticate });
    expect((await server.send("/studio/v1/runs", { ...bearer, "x-omega-project-authorization": USER_CREDENTIAL })).status).toBe(200);
    expect(authenticate).toHaveBeenCalledOnce();
    expect(server.seen).toEqual([{ operationId: "listRuns", principal: { kind: "user", id: "alice" } }, { operationId: "listProjects", principal: { kind: "user", id: "alice" } }]);
    expect(server.upstreamCalls.map(call => [call.headers["x-omega-actor"], call.headers["x-omega-project-authorization"]])).toEqual([["user:alice", USER_CREDENTIAL]]);
  });

  it("RULING-2 serve bearer + a refused or throwing project credential is the no-identity 401, not service", async () => {
    const authenticate = knowsAlice();
    const server = await front({ authenticate });
    const refused = await server.send("/studio/v1/runs", { ...bearer, "x-omega-project-authorization": "Bearer someone-else" });
    expect(refused.status).toBe(401);
    expect(JSON.parse(refused.body)).toEqual(NO_IDENTITY);
    const throwing = await front({ authenticate: () => { throw new Error("synthetic verifier failure"); } });
    const thrown = await throwing.send("/studio/v1/runs", { ...bearer, "x-omega-project-authorization": USER_CREDENTIAL });
    expect(thrown.status).toBe(401);
    expect(thrown.body).toBe(refused.body);
    expect([...server.seen, ...throwing.seen]).toEqual([]);
  });

  it("RULING-3 serve bearer alone is the no-identity 401, not service: authenticate runs with no user credential", async () => {
    const authenticate = knowsAlice();
    const server = await front({ authenticate });
    const reply = await server.send("/studio/v1/runs", bearer);
    expect(reply.status).toBe(401);
    expect(JSON.parse(reply.body)).toEqual(NO_IDENTITY);
    expect(authenticate).toHaveBeenCalledOnce();
    expect(server.seen).toEqual([]);
  });

  it("RULING-4 the user credential alone is authenticated as today", async () => {
    const authenticate = knowsAlice();
    const server = await front({ authenticate });
    expect((await server.send("/studio/v1/runs", { "x-omega-project-authorization": USER_CREDENTIAL })).status).toBe(200);
    expect(server.seen).toEqual([{ operationId: "listRuns", principal: { kind: "user", id: "alice" } }, { operationId: "listProjects", principal: { kind: "user", id: "alice" } }]);
  });

  it("CONTROL-1 no project auth: the serve token stays { kind: 'token' } and the platform header changes no answer", async () => {
    const server = await front();
    const none = await server.send("/studio/v1/runs");
    expect(none.status).toBe(401);
    expect(JSON.parse(none.body)).toEqual({ error: { code: "unauthorized", message: "This request carries no valid bearer token for this agent server.", details: { expects: "serve_token" } } });
    expect((await server.send("/studio/v1/runs", platform)).body).toBe(none.body);
    expect((await server.send("/studio/v1/runs", { authorization: `Bearer ${ROTATED_OUT}` })).status).toBe(401);
    for (const headers of [bearer, { ...bearer, ...platform }, { ...bearer, "x-omega-platform-authorization": `Bearer ${OTHER_PLATFORM}` }, { ...bearer, "x-omega-platform-authorization": "" }]) {
      expect((await server.send("/studio/v1/runs", headers)).status).toBe(200);
    }
    expect(server.seen.map(item => item.principal)).toEqual(Array(8).fill({ kind: "token" }));
    expect(server.seen.map(item => item.operationId)).toEqual(Array(4).fill(["listRuns", "listProjects"]).flat());
    expect(server.upstreamCalls.map(call => call.headers["x-omega-actor"])).toEqual(Array(4).fill("token"));
  });

  it("CONTROL-2 GET /health: the service request and a plain serve token add activity, others do not, and no handler is asked", async () => {
    const authenticate = knowsAlice();
    const server = await front({ authenticate });
    for (const headers of [{ ...bearer, ...platform }, bearer, { ...bearer, "x-omega-project-authorization": USER_CREDENTIAL }, platform, {}, { "x-omega-project-authorization": `Bearer ${TOKEN}` }]) {
      expect((await server.send("/health", headers)).status).toBe(200);
    }
    expect(server.healthActivity).toEqual([true, true, true, false, false, false]);
    expect(authenticate).not.toHaveBeenCalled();
    expect(server.seen).toEqual([]);
  });
});

// Follow-up rulings on the GAP16 service identity. RED-G* rows fail on dea29219 (the server starts with a platform digest
// equal to the serve token's); PIN-G* and CONTROL-G* rows hold there and pin what the follow-up keeps.
describe("GAP16 follow-up: the platform digest is its own, and its header stops at the front", () => {
  const DISTINCT = `${DIGEST_ENV} must differ from every other credential digest this server holds.`;
  const FORMAT = `${DIGEST_ENV} must be sha256:<64 hex digits>.`;
  const DISPATCH_BEARER = "omega-dispatch.v1.fixture.signature";
  const DISPATCHER = { kind: "dispatch", id: "dispatch:ops" };

  /** A route on its own mount that answers the principal and the credential header it was handed. */
  const echoRoute = (name: string, prefix: string, access: "open" | "public"): ServeMount => ({
    name, matches: ({ pathname }) => pathname.startsWith(prefix), access: () => access,
    handle: (context) => {
      context.req.resume();
      context.sendJson(200, { principal: context.principal ?? null, platform: context.req.headers["x-omega-platform-authorization"] ?? null,
        raw: context.req.rawHeaders.filter((_, index) => index % 2 === 0).map(item => item.toLowerCase()) });
    }
  });
  const echoMounts = [echoRoute("fixture-open-route", "/open/", "open"), echoRoute("fixture-public-route", "/public/", "public")];

  /** A dispatch verifier stand-in that admits every omega-dispatch bearer as one subject, for the project route. */
  function dispatchStub() {
    let consumed = 0;
    const admit = vi.fn(async (_bearer: string) => ({
      body: Buffer.alloc(0), tenant: "fixture-tenant", op: "createRunStream", mount: "fixture-project-route", principal: DISPATCHER,
      owns: () => false, scope: null, thread: null, recordStart: () => undefined, recordCarryOn: () => undefined,
      consume: () => { consumed += 1; return 0; }
    }));
    return { dispatch: Object.assign(admit, { tenant: "fixture-tenant" }), admit, consumed: () => consumed };
  }

  it("RED-G1 a platform digest equal to the serve token's digest refuses to start, with a fixed reason that names no value", async () => {
    const serve = serveTokenDigest(TOKEN);
    const hex = serve.slice("sha256:".length);
    for (const options of [
      { platformCredentialDigest: serve },
      { platformCredentialDigest: ` sha256:${hex.toUpperCase()} ` },
      { platformCredentialDigest: serve.toUpperCase() },
      { env: { [DIGEST_ENV]: serve } }
    ]) {
      const error = await startError(options);
      expect(error, JSON.stringify(Object.keys(options))).toBeInstanceOf(Error);
      expect(error!.message).toBe(DISTINCT);
      expect(error!.message.toLowerCase()).not.toContain(hex);
    }
    // Control: a digest of another credential starts, by option and by variable.
    expect(await startError({ platformCredentialDigest: PLATFORM_DIGEST })).toBeUndefined();
    expect(await startError({ env: { [DIGEST_ENV]: PLATFORM_DIGEST } })).toBeUndefined();
  });

  it("PIN-G2 a platform digest that is not sha256:<64 hex digits> refuses to start with the fixed format reason", async () => {
    const malformed = [`sha256:${"a".repeat(63)}`, `sha256:${"a".repeat(65)}`, "a".repeat(64), `sha256:${"g".repeat(64)}`,
      `sha256:${"a".repeat(32)} ${"a".repeat(32)}`, `sha512:${"a".repeat(64)}`, "sha256:"];
    for (const value of malformed) {
      for (const options of [{ platformCredentialDigest: value }, { env: { [DIGEST_ENV]: value } }]) {
        const error = await startError(options);
        expect(error, value.slice(0, 12)).toBeInstanceOf(Error);
        expect(error!.message).toBe(FORMAT);
        expect(error!.message).not.toContain("aaaaaaaa");
      }
    }
  });

  it("CONTROL-G3 without project auth the platform header is removed on every path: Studio, a token route, an open route and a public route never see it", async () => {
    const configured = await front({ mounts: echoMounts });
    const unconfigured = await front({ mounts: echoMounts, digest: null });
    const variants = [platform, { ...bearer, ...platform }, { ...bearer, "x-omega-platform-authorization": `Bearer ${OTHER_PLATFORM}` },
      { ...bearer, "x-omega-platform-authorization": [`Bearer ${PLATFORM}`, `Bearer ${PLATFORM}`] }, { ...bearer, "x-omega-platform-authorization": "" }];
    for (const server of [configured, unconfigured]) {
      const statuses: number[] = [];
      for (const headers of variants) {
        for (const pathname of ["/studio/v1/runs", "/project/whoami", "/open/echo", "/public/echo"]) {
          const reply = await server.send(pathname, headers);
          statuses.push(reply.status);
          expect(reply.body).not.toContain(PLATFORM);
          if (reply.status !== 200 || pathname === "/studio/v1/runs") continue;
          const saw = JSON.parse(reply.body) as { principal: unknown; platform: unknown; raw: string[] };
          expect(saw.platform, pathname).toBeNull();
          expect(saw.raw, pathname).not.toContain("x-omega-platform-authorization");
          // Without project auth no header makes the service identity: the serve token stays { kind: "token" }.
          expect(saw.principal).not.toEqual({ kind: "service" });
        }
      }
      // Only the serve token admits Studio and the token route; the open and public routes answer everyone.
      expect(statuses).toEqual([401, 401, 200, 200, ...Array(4).fill([200, 200, 200, 200]).flat()]);
      expect(server.upstreamCalls).toHaveLength(4);
      for (const call of server.upstreamCalls) {
        expect(Object.keys(call.headers)).not.toContain("x-omega-platform-authorization");
        expect(JSON.stringify(call)).not.toContain(PLATFORM);
        expect(call.headers["x-omega-actor"]).toBe("token");
      }
    }
  });

  it("CONTROL-G4 a dispatch credential next to the platform header is admitted as dispatch, the header dropped, never the service identity", async () => {
    for (const authenticate of [admitsEveryone(), undefined]) {
      const stub = dispatchStub();
      const server = await front({ dispatch: stub.dispatch, ...(authenticate === undefined ? {} : { authenticate }) });
      for (const headers of [{ authorization: `Bearer ${DISPATCH_BEARER}`, ...platform },
        { authorization: `Bearer ${DISPATCH_BEARER}`, ...platform, "x-omega-project-authorization": USER_CREDENTIAL }]) {
        const reply = await server.send("/project/whoami", headers);
        expect(reply.status).toBe(200);
        const saw = JSON.parse(reply.body) as { principal: unknown; platform: unknown; raw: string[] };
        expect(saw.principal).toEqual(DISPATCHER);
        expect(saw.platform).toBeNull();
        expect(saw.raw).not.toContain("x-omega-platform-authorization");
        expect(reply.body).not.toContain(PLATFORM);
      }
      expect(stub.admit.mock.calls.map(call => call[0])).toEqual([DISPATCH_BEARER, DISPATCH_BEARER]);
      expect(stub.consumed()).toBe(2);
      if (authenticate !== undefined) expect(authenticate).not.toHaveBeenCalled();
      expect(server.seen).toEqual([]);
    }
  });
});
