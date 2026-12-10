// The run count on omega serve's local deployments read, through the real front server: who may read it, what a failed read
// leaves in the answer and in the server's log. The Docker gate in front of the read (liveRunCount: the boot proven, its port
// bound on loopback) is left out, as in local-deployments-run-count.test.ts: no Docker is run. In its place the deploy code's own
// readRuntimeRunCount runs against a stand-in server on 127.0.0.1 that misbehaves one way per case (a redirect, no answer, an
// oversized reply, a refusal or a reply that is not JSON, the last three echoing the bearer they got), or the read throws.
// Every case answers 200 with the item and no runCount, and no deployment token text reaches the answer or the log lines.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalDeploymentRecord, LocalRevision } from "../deploy/local-record.js";

const state = vi.hoisted(() => ({
  calls: 0,
  port: 0,
  run: undefined as undefined | ((root: string, name: string) => Promise<number | undefined>)
}));
vi.mock("../deploy/local-runtime-runs.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../deploy/local-runtime-runs.js")>();
  return {
    ...real,
    liveRunCount: async (_docker: unknown, root: string, name: string) => {
      state.calls += 1;
      return state.run === undefined ? await real.readRuntimeRunCount(root, name, state.port) : await state.run(root, name);
    }
  };
});
// The records are managed (omega serve reads a run count only for a managed record) and their runtime stop reads as no stop
// held, so each one reads live and its count read runs.
vi.mock("../deploy/local-docker-ops.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../deploy/local-docker-ops.js")>(),
  liveRuntimeStop: async () => ({ readable: true, stop: undefined })
}));

const { startAgentServer } = await import("./agent-server.js");
const { createLocalDeploymentsMount } = await import("./local-deployments.js");
const { recordDirectory, tokenFileOf, writeLocalRecord } = await import("../deploy/local-record.js");
type Handle = Awaited<ReturnType<typeof startAgentServer>>;

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SERVE_TOKEN = "synthetic-run-count-guard-serve-token-0000000";
const DEPLOY_TOKEN = "synthetic-run-count-guard-deploy-token-000000";
const OUTSIDE_TOKEN = "synthetic-run-count-guard-outside-token-00000";
const THROWN = `synthetic count read failure carrying ${DEPLOY_TOKEN}`;
let dir: string, root: string, linked: string, serve: Handle, denying: Handle, contained: Handle;
const stubs: Server[] = [];
const logs: string[] = [];

function revision(n: number): LocalRevision {
  return { revision: n, image: `omega-deploy-walk:r${n}`, container: `omega-deploy-walk-r${n}`, createdAt: "2026-11-29T09:00:00.000Z", status: "live",
    bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) } as LocalRevision;
}
const liveRecord = (name: string) => ({ schema: "omega-local-deployment/1", name, prefix: "omega-deploy", port: 18_791, volume: `omega-deploy-${name}-data`,
  studio: true, current: 1, revisions: [revision(1)], managed: { containerId: "b".repeat(64), controlUrl: "http://127.0.0.1:8791",
    receipt: { runtime: { deploymentId: name, revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" }, phase: "active", operationId: "bootstrap-boot-one",
      committedAdmissionGeneration: 1 } } }) as LocalDeploymentRecord;

/** A stand-in runtime on 127.0.0.1 that records each request's URL and Authorization header, and answers with `reply`. */
async function stub(reply: (request: IncomingMessage, response: import("node:http").ServerResponse) => void) {
  const seen: Array<{ url: string | undefined; authorization: string | undefined }> = [];
  const server = createServer((request, response) => { seen.push({ url: request.url, authorization: request.headers.authorization }); reply(request, response); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stubs.push(server);
  const address = server.address();
  return { seen, port: typeof address === "object" && address !== null ? address.port : 0 };
}

async function get(handle: Handle, pathname: string, authorization: string | null = `Bearer ${SERVE_TOKEN}`) {
  const response = await fetch(`${handle.url}${pathname}`, { headers: authorization === null ? {} : { authorization } });
  return { status: response.status, text: await response.text(), challenge: response.headers.get("www-authenticate") };
}

/**
 * The list item and the detail answer for `name` through the real server, one after the other: a server whose reads of one
 * deployment each import the mocked module at the same time can resolve the module itself for one of them.
 */
async function listAndDetail(name: string, handle: Handle = serve) {
  const list = await get(handle, "/studio/v1/deployments");
  const detail = await get(handle, `/studio/v1/deployments/${name}`);
  expect(list.status).toBe(200);
  expect(detail.status).toBe(200);
  const item = (JSON.parse(list.text) as Record<string, unknown>[]).find((entry) => entry.name === name);
  return { list, detail, item: item!, one: JSON.parse(detail.text) as Record<string, unknown> };
}

function expectNoTokenText(...texts: string[]): void {
  for (const text of texts) for (const secret of [DEPLOY_TOKEN, OUTSIDE_TOKEN, SERVE_TOKEN]) expect(text).not.toContain(secret);
}

beforeAll(async () => {
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "local-deployments-run-count-guard-"));
  root = path.join(dir, "project");
  await cp(FIXTURE, root, { recursive: true });
  writeLocalRecord(root, liveRecord("walk"), 0);
  writeFileSync(tokenFileOf(root, "walk"), `${DEPLOY_TOKEN}\n`, { mode: 0o600 });
  // A second project whose one deployment, evil, has a <name> directory that is a symlink to a folder outside the project
  // holding a live record and a token.
  linked = path.join(dir, "linked");
  await cp(FIXTURE, linked, { recursive: true });
  const outside = path.join(dir, "outside");
  writeLocalRecord(outside, liveRecord("evil"), 0);
  writeFileSync(tokenFileOf(outside, "evil"), `${OUTSIDE_TOKEN}\n`, { mode: 0o600 });
  mkdirSync(path.dirname(recordDirectory(linked, "evil")), { recursive: true });
  symlinkSync(recordDirectory(outside, "evil"), recordDirectory(linked, "evil"), "dir");
  mkdirSync(path.join(dir, "stores"), { recursive: true });
  const env = { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOYMENT_STOPPED: "" };
  serve = await startAgentServer({ projectPath: root, port: 0, token: SERVE_TOKEN, storePath: path.join(dir, "stores", "serve.sqlite"), graceMs: 100, env });
  denying = await startAgentServer({ projectPath: root, port: 0, token: SERVE_TOKEN, storePath: path.join(dir, "stores", "denying.sqlite"), graceMs: 100, env,
    auth: { "deployment:read": () => ({ allow: false, status: 403, reason: "No deployment read" }) } });
  contained = await startAgentServer({ projectPath: linked, port: 0, token: SERVE_TOKEN, storePath: path.join(dir, "stores", "contained.sqlite"), graceMs: 100, env });
}, 120_000);

afterAll(async () => {
  await serve?.close();
  await denying?.close();
  await contained?.close();
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  state.calls = 0;
  state.run = undefined;
  logs.length = 0;
  const keep = (chunk: unknown) => { logs.push(typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)); };
  for (const stream of [process.stderr, process.stdout]) {
    const write = stream.write.bind(stream);
    vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => { keep(chunk); return (write as (...args: unknown[]) => boolean)(chunk, ...rest); }) as typeof stream.write);
  }
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[method].bind(console);
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { keep(args.map(String).join(" ")); original(...args); });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of stubs.splice(0)) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

describe("the run count read on omega serve: authorization, failures and log lines", { timeout: 60_000 }, () => {
  it("reads the count with the deployment token only in that request's Authorization header (the control case)", async () => {
    const runtime = await stub((_request, response) => { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ runs: [], total: 3, nextOffset: null })); });
    state.port = runtime.port;
    const { list, detail, item, one } = await listAndDetail("walk");
    expect(item).toMatchObject({ name: "walk", status: "live", runCount: 3 });
    expect(one).toMatchObject({ name: "walk", status: "live", runCount: 3 });
    expect(runtime.seen).toEqual([{ url: "/studio/v1/runs?limit=1", authorization: `Bearer ${DEPLOY_TOKEN}` }, { url: "/studio/v1/runs?limit=1", authorization: `Bearer ${DEPLOY_TOKEN}` }]);
    expectNoTokenText(list.text, detail.text, ...logs);
  });

  it("answers a request without the serve token with the runs list's 401 and reads no count", async () => {
    for (const authorization of [null, "Bearer not-the-serve-token"]) {
      const runs = await get(serve, "/studio/v1/runs", authorization);
      expect(runs.status).toBe(401);
      for (const pathname of ["/studio/v1/deployments", "/studio/v1/deployments/walk"]) {
        const answer = await get(serve, pathname, authorization);
        expect(answer, pathname).toEqual(runs);
        expect(answer.text).not.toContain("runCount");
        expectNoTokenText(answer.text);
      }
    }
    expect(state.calls).toBe(0);
    expectNoTokenText(...logs);
  });

  it("answers a token refused deployment:read with the deployment stop read's refusal and reads no count", async () => {
    const existing = await get(denying, "/studio/v1/deployment/stop");
    expect(existing.status).toBe(403);
    for (const pathname of ["/studio/v1/deployments", "/studio/v1/deployments/walk"]) {
      const answer = await get(denying, pathname);
      expect(answer, pathname).toEqual(existing);
      expect(answer.text).not.toContain("runCount");
    }
    expect(state.calls).toBe(0);
    expectNoTokenText(...logs);
  });

  it("does not follow a 302 from the runtime: no count, one request per read and none to the redirect target", async () => {
    const target = await stub((_request, response) => { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ runs: [], total: 9, nextOffset: null })); });
    const runtime = await stub((_request, response) => { response.writeHead(302, { location: `http://127.0.0.1:${target.port}/studio/v1/runs?limit=1` }).end(); });
    state.port = runtime.port;
    const { list, detail, item, one } = await listAndDetail("walk");
    expect(Object.hasOwn(item, "runCount")).toBe(false);
    expect(Object.hasOwn(one, "runCount")).toBe(false);
    expect(runtime.seen).toHaveLength(2);
    expect(target.seen).toEqual([]);
    expectNoTokenText(list.text, detail.text, ...logs);
  });

  it("gives no count within the 5 s bound when the runtime does not answer", async () => {
    const runtime = await stub(() => undefined);
    state.port = runtime.port;
    const answers: Array<{ text: string; item: Record<string, unknown> | undefined; elapsed: number }> = [];
    for (const pathname of ["/studio/v1/deployments", "/studio/v1/deployments/walk"]) {
      const started = performance.now();
      const answer = await get(serve, pathname);
      const elapsed = performance.now() - started;
      expect(answer.status, pathname).toBe(200);
      const body = JSON.parse(answer.text) as Record<string, unknown> | Record<string, unknown>[];
      answers.push({ text: answer.text, item: Array.isArray(body) ? body.find((entry) => entry.name === "walk") : body, elapsed });
    }
    for (const { item, elapsed } of answers) {
      expect(item).toMatchObject({ name: "walk", status: "live" });
      expect(Object.hasOwn(item!, "runCount")).toBe(false);
      expect(elapsed).toBeGreaterThanOrEqual(4_500);
      expect(elapsed).toBeLessThan(7_000);
    }
    expect(runtime.seen).toHaveLength(2);
    expectNoTokenText(...answers.map((answer) => answer.text), ...logs);
  });

  it("gives no count for a reply over 64 KiB, even one holding a whole-number total and the bearer it got", async () => {
    const runtime = await stub((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ runs: [], total: 7, nextOffset: null, echo: request.headers.authorization, pad: "x".repeat(70 * 1024) }));
    });
    state.port = runtime.port;
    const { list, detail, item, one } = await listAndDetail("walk");
    expect(Object.hasOwn(item, "runCount")).toBe(false);
    expect(Object.hasOwn(one, "runCount")).toBe(false);
    expectNoTokenText(list.text, detail.text, ...logs);
  });

  it("gives no count for a refusal or a reply that is not JSON, each echoing the bearer it got", async () => {
    for (const [status, type] of [[401, "application/json"], [500, "text/plain"], [200, "text/plain"]] as const) {
      const runtime = await stub((request, response) => {
        response.writeHead(status, { "content-type": type });
        response.end(type === "application/json" ? JSON.stringify({ error: { code: "unauthorized", message: `bad token ${request.headers.authorization}` } }) : `echo ${request.headers.authorization}`);
      });
      state.port = runtime.port;
      const { list, detail, item, one } = await listAndDetail("walk");
      expect(Object.hasOwn(item, "runCount"), `${status} ${type}`).toBe(false);
      expect(Object.hasOwn(one, "runCount"), `${status} ${type}`).toBe(false);
      expectNoTokenText(list.text, detail.text, ...logs);
    }
  });

  it("reads no count and sends nothing for a deployment directory that links outside the project", async () => {
    const runtime = await stub((_request, response) => { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ runs: [], total: 5, nextOffset: null })); });
    state.port = runtime.port;
    const { list, detail, item, one } = await listAndDetail("evil", contained);
    expect(item).toMatchObject({ name: "evil", status: "live" });
    expect(one).toMatchObject({ name: "evil", status: "live" });
    expect(state.calls).toBe(2);
    expect(Object.hasOwn(item, "runCount")).toBe(false);
    expect(Object.hasOwn(one, "runCount")).toBe(false);
    expect(runtime.seen).toEqual([]);
    expectNoTokenText(list.text, detail.text, ...logs);
  });

  it("logs one constant line naming the deployment when the count read throws, with none of the thrown text", async () => {
    state.run = async () => { throw new Error(THROWN); };
    const { list, detail, item, one } = await listAndDetail("walk");
    expect(Object.hasOwn(item, "runCount")).toBe(false);
    expect(Object.hasOwn(one, "runCount")).toBe(false);
    const lines = logs.join("").split("\n").filter((line) => line.includes("walk"));
    expect(lines).toEqual([
      "omega serve: the local deployment record walk could not be read (LocalRunCountReadError: The run count could not be read.)",
      "omega serve: the local deployment record walk could not be read (LocalRunCountReadError: The run count could not be read.)"
    ]);
    for (const text of [list.text, detail.text, ...logs]) expect(text).not.toContain("synthetic count read failure");
    expectNoTokenText(list.text, detail.text, ...logs);
  });

  it("hands onReadError the deployment name and a constant error, with nothing of what the count read threw", async () => {
    const told: Array<{ name: string; error: unknown }> = [];
    const mount = createLocalDeploymentsMount({ projectRoot: root, project: () => "fixture", onReadError: (name, error) => { told.push({ name, error }); },
      runtimeRuns: async () => { throw new Error(THROWN); } });
    let answer: { status: number; body: unknown } | undefined;
    await mount.handle({ method: "GET", pathname: "/studio/v1/deployments/walk", search: "", studioPage: false, cors: {}, tokenAccepted: true,
      sendJson: (status: number, body: unknown) => { answer = { status, body }; },
      sendError: (status: number, code: string) => { answer = { status, body: { error: { code } } }; } } as unknown as Parameters<typeof mount.handle>[0]);
    expect(answer?.status).toBe(200);
    expect(Object.hasOwn(answer!.body as object, "runCount")).toBe(false);
    expect(told).toHaveLength(1);
    expect(told[0]!.name).toBe("walk");
    expect(told[0]!.error).toBeInstanceOf(Error);
    const error = told[0]!.error as Error;
    expect({ name: error.name, message: error.message, cause: error.cause }).toEqual({ name: "LocalRunCountReadError", message: "The run count could not be read.", cause: undefined });
    expect(JSON.stringify(told) + String(error.stack)).not.toContain("synthetic count read failure");
    expectNoTokenText(JSON.stringify(told), String(error.stack));
  });
});
