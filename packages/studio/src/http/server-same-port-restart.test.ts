// Real loopback servers and pooled clients; no transport mocks or request retries.
import { Agent, request as rawHttpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startStudioServer, type StudioServerHandle, type StudioServerOptions } from "../http/server.js";
import type { StudioProject } from "../project/types.js";

type Deploy = NonNullable<StudioServerOptions["deploy"]>;
type HttpReply = {
  status: number;
  body: string;
  connection: string | undefined;
  socket: IncomingMessage["socket"];
  reusedSocket: boolean;
};
const TOKEN = "studio_restart_synthetic_unit_token_0000000"; // 43 characters, like a real base64url Studio token
const ROUTE = "/studio/v1/deploy";
const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
  edges: [{ id: "input-final", source: "input", target: "final" }]
};
const project: StudioProject = {
  name: "restart-project", root: "/unit-fixture/restart-project", source: "manifest", secretValues: [],
  entries: [{ id: "echo", kind: "workflow", label: "Echo", source: { module: "./entry.js", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow } } }]
};
const servers = new Set<StudioServerHandle>();
const agents = new Set<Agent>();
const requests = new Set<ClientRequest>();
const releases = new Set<() => void>();

afterEach(async () => {
  for (const release of releases) release();
  releases.clear();
  for (const req of requests) req.destroy();
  requests.clear();
  for (const agent of agents) agent.destroy();
  agents.clear();
  const closing = [...servers];
  servers.clear();
  await Promise.all(closing.map((server) => server.close()));
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
async function start(deploy: Deploy, port = 0) {
  const server = await startStudioServer({
    project, token: TOKEN, store: new InMemoryWorkflowRunStore(),
    host: "127.0.0.1", port, deploy, contentLane: "off"
  });
  servers.add(server);
  return server;
}
async function close(server: StudioServerHandle) {
  await server.close();
  servers.delete(server);
}
function keepAliveAgent() {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agents.add(agent);
  return agent;
}
function traffic(server: StudioServerHandle) {
  const seen: string[] = [];
  server.server.on("request", (req) => { seen.push(`${req.method} ${req.url}`); });
  return seen;
}
function sameOrigin(previous: StudioServerHandle, replacement: StudioServerHandle) {
  expect(replacement.port).toBe(previous.port);
  expect(replacement.url).toBe(previous.url);
  expect(replacement.token).toBe(previous.token);
}
async function pooledFetch(server: StudioServerHandle, method: "GET" | "POST" = "GET") {
  // Intentionally use the unchanged global dispatcher, not agent:false or a new pool.
  const response = await fetch(`${server.url}${ROUTE}`, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(method === "POST" ? { body: "{}" } : {}), signal: AbortSignal.timeout(4_000)
  });
  return { status: response.status, body: await response.text() };
}
function pooledHttp(server: StudioServerHandle, agent: Agent, method: "GET" | "POST" = "GET", holdBody = false) {
  let req!: ClientRequest;
  const response = new Promise<HttpReply>((resolve, reject) => {
    req = rawHttpRequest(`${server.url}${ROUTE}`, {
      agent, method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
        ...(method === "POST" ? { "content-length": "2" } : {}) }
    }, (res) => {
      const socket = res.socket;
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.once("error", reject);
      res.once("aborted", () => reject(new Error("HTTP response aborted before its body completed")));
      res.once("end", () => resolve({ status: res.statusCode ?? 0, body,
        connection: res.headers.connection, socket, reusedSocket: req.reusedSocket }));
    });
    requests.add(req);
    req.once("close", () => { requests.delete(req); });
    req.once("error", reject);
    req.setTimeout(4_000, () => req.destroy(new Error("HTTP request deadline exceeded")));
    if (holdBody) req.write("{");
    else req.end(method === "POST" ? "{}" : undefined);
  });
  // A held request can fail while the test awaits its server-side entry barrier.
  // Observe that rejection immediately without swallowing it from the returned promise.
  void response.catch(() => undefined);
  return { response, completeBody: () => { req.end("}"); } };
}

describe("Studio same-port restart with pooled connections", () => {
  // R1 is coverage, not deterministic RED evidence: idle-pool FIN timing can vary.
  it("R1 global fetch GET and POST reach the replacement without a retry", async () => {
    const previousDeploy = vi.fn<Deploy>(async () => 0);
    const previous = await start(previousDeploy);
    const previousTraffic = traffic(previous);
    const warm = await pooledFetch(previous);
    expect(warm.status).toBe(200);
    expect(JSON.parse(warm.body)).toMatchObject({ attempt: 0, state: "idle" });

    await close(previous);
    const replacementDeploy = vi.fn<Deploy>(async () => 0);
    const replacement = await start(replacementDeploy, previous.port);
    const replacementTraffic = traffic(replacement);
    sameOrigin(previous, replacement);
    // No delay, dispatcher reset, connection override, or catch-and-retry after restart.
    const read = await pooledFetch(replacement);
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body)).toMatchObject({ attempt: 0, state: "idle" });
    const write = await pooledFetch(replacement, "POST");
    expect(write.status).toBe(202);
    expect(JSON.parse(write.body)).toMatchObject({ attempt: 1 });
    expect(previousTraffic).toEqual([`GET ${ROUTE}`]);
    expect(replacementTraffic).toEqual([`GET ${ROUTE}`, `POST ${ROUTE}`]);
    expect(previousDeploy).not.toHaveBeenCalled();
    expect(replacementDeploy).toHaveBeenCalledOnce();
  }, 15_000);

  // Deterministic RED: base keeps this late-finishing response alive until its 2000 ms close deadline.
  it("R3 an in-flight response closes its connection and drains under 1000 ms before same-port reuse", async () => {
    const agent = keepAliveAgent();
    const done = deferred<number>();
    releases.add(() => done.resolve(0));
    const previousDeploy = vi.fn<Deploy>(() => done.promise);
    const previous = await start(previousDeploy);
    const warm = await pooledHttp(previous, agent, "POST").response;
    expect(warm.status).toBe(202);
    expect(previousDeploy).toHaveBeenCalledOnce();

    // A pending deploy alone is insufficient: POST already returned 202 above.
    // Hold the next POST's final body byte so its real HTTP handler is still pending.
    const entered = deferred<ServerResponse>();
    previous.server.once("request", (_req, res) => { entered.resolve(res); });
    const pending = pooledHttp(previous, agent, "POST", true);
    const inFlight = await Promise.race([entered.promise, pending.response.then(() => {
      throw new Error("The partial-body request completed before its release barrier");
    })]);
    expect(inFlight.headersSent).toBe(false);
    expect(inFlight.writableEnded).toBe(false);
    const closeStarted = performance.now();
    const closing = previous.close();
    void closing.catch(() => undefined);
    done.resolve(0);
    pending.completeBody();
    const drained = await pending.response;
    await closing;
    const closeElapsedMs = performance.now() - closeStarted;
    servers.delete(previous);
    expect(drained.reusedSocket).toBe(true);
    expect(drained.socket).toBe(warm.socket);

    const replacement = await start(async () => 0, previous.port);
    const replacementTraffic = traffic(replacement);
    sameOrigin(previous, replacement);
    const read = await pooledHttp(replacement, agent).response;
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body)).toMatchObject({ attempt: 0, state: "idle" });
    expect(replacementTraffic).toEqual([`GET ${ROUTE}`]);
    expect(read.socket).not.toBe(warm.socket);
    // A shutdown refusal is still a response that must drain, not a successful deploy.
    // Check after the complete restart so even the RED case exercises server B.
    expect.soft(drained.connection?.toLowerCase()).toBe("close");
    expect(closeElapsedMs).toBeLessThan(1_000);
  }, 15_000);

  // Historical first-POST coverage, not deterministic RED evidence; never retry this write.
  it("R4 global fetch POST is the first request to the replacement and deploys once", async () => {
    const previousDeploy = vi.fn<Deploy>(async () => 0);
    const previous = await start(previousDeploy);
    const previousTraffic = traffic(previous);
    const warm = await pooledFetch(previous);
    expect(warm.status).toBe(200);
    expect(JSON.parse(warm.body)).toMatchObject({ attempt: 0, state: "idle" });

    await close(previous);
    const replacementDeploy = vi.fn<Deploy>(async () => 0);
    const replacement = await start(replacementDeploy, previous.port);
    const replacementTraffic = traffic(replacement);
    sameOrigin(previous, replacement);
    // No preceding GET, new dispatcher, delay, connection override or retry.
    const write = await pooledFetch(replacement, "POST");
    expect(write.status).toBe(202);
    expect(JSON.parse(write.body)).toMatchObject({ attempt: 1 });
    expect(previousTraffic).toEqual([`GET ${ROUTE}`]);
    expect(replacementTraffic).toEqual([`POST ${ROUTE}`]);
    expect(previousDeploy).not.toHaveBeenCalled();
    expect(replacementDeploy).toHaveBeenCalledOnce();
  }, 15_000);
});
