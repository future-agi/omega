import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { OmegaRuntime, type AgentWorkflow, type WorkflowRunStore } from "@omega/core";
import { createDeterministicStudioFixture } from "./fixture.js";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { withStudioToken } from "@omega/studio-protocol";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

let handles: StudioServerHandle[] = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
});

describe("local Studio server", () => {
  it("serves the real graph, executes the real runner, and exposes its real events", async () => {
    const deterministic = createDeterministicStudioFixture();
    const server = await startStudioServer({ token: TOKEN, fixture: deterministic.fixture, store: deterministic.store });
    handles.push(server);

    // The page itself (built assets, CSP nonce) is covered by routes/ui-assets.test.ts.
    const pageResponse = await fetch(`${server.url}/`);
    expect(pageResponse.headers.get("content-type")).toContain("text/html");

    const infoResponse = await fetch(`${server.url}/studio/v1/info`);
    expect(infoResponse.status).toBe(200);
    expect(await infoResponse.json()).toMatchObject({
      protocol: "studio-protocol/1.0",
      capabilities: expect.arrayContaining(["graph", "runs", "events", "resume"])
    });
    const entries = await fetch(`${server.url}/studio/v1/entries`).then((response) => response.json());
    expect(entries.entries).toEqual([expect.objectContaining({ id: "studio-fixture-workflow", runnable: true, default: true })]);

    const graphResponse = await fetch(`${server.url}/studio/v1/entries/studio-fixture-workflow/graph`);
    const graph = await graphResponse.json() as { nodes: Array<{ id: string; kind: string }>; edges: Array<{ source: string; target: string }> };
    expect(graphResponse.status).toBe(200);
    expect(graph.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "input", kind: "input" }),
      expect.objectContaining({ id: "answer", kind: "agent" })
    ]));
    expect(graph.edges).toEqual(expect.arrayContaining([expect.objectContaining({ source: "input", target: "answer" })]));

    const runResponse = await fetch(`${server.url}/studio/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "hello" })
    });
    expect(runResponse.status).toBe(200);
    const run = await runResponse.json() as { id: string; status: string; output: unknown; steps: unknown[] };
    expect(run.status).toBe("succeeded");
    expect(run.output).toMatchObject({ content: "Studio says hello.", agentId: "studio-agent" });
    expect(run.steps.length).toBeGreaterThan(0);
    expect(deterministic.model.calls).toBe(1);

    const eventsResponse = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(run.id)}/stream`);
    const events = await eventsResponse.text();
    expect(eventsResponse.status).toBe(200);
    expect(events).toContain("event: workflow.started");
    expect(events).toContain("event: workflow.step.finished");
    expect(events).toContain('"content":"Studio says hello."');
  });

  it("serves IPv6 loopback requests and rejects malformed run ids", async () => {
    const deterministic = createDeterministicStudioFixture();
    const server = await startStudioServer({ token: TOKEN, fixture: deterministic.fixture, store: deterministic.store, host: "[::1]" });
    expect(server.url).toMatch(/^http:\/\/\[::1\]:\d+$/);
    handles.push(server);

    const infoResponse = await fetch(`${server.url}/studio/v1/info`);
    expect(infoResponse.status).toBe(200);
    expect((await infoResponse.json()).protocol).toBe("studio-protocol/1.0");

    const malformedResponse = await fetch(`${server.url}/studio/v1/runs/%ZZ`);
    expect(malformedResponse.status).toBe(400);
    expect(await malformedResponse.json()).toMatchObject({ error: { code: "invalid_request" } });
  });

  it("rejects foreign Origin and DNS-rebinding Host", async () => {
    const deterministic = createDeterministicStudioFixture();
    const server = await startStudioServer({ token: TOKEN, fixture: deterministic.fixture, store: deterministic.store });
    handles.push(server);

    const originResponse = await fetch(`${server.url}/studio/v1/info`, { headers: { origin: "http://evil.example" } });
    expect(originResponse.status).toBe(403);
    expect(await originResponse.json()).toMatchObject({ error: { code: "origin_forbidden" } });

    const hostResponse = await requestJson(server.url, "/studio/v1/info", { host: "attacker.example" });
    expect(hostResponse.status).toBe(403);
    expect(hostResponse.body).toMatchObject({ error: { code: "host_forbidden" } });

    const crossPort = await requestJson(server.url, "/studio/v1/info", { origin: `http://127.0.0.1:${server.port + 1}` });
    expect(crossPort.status).toBe(403);
    expect(crossPort.body).toMatchObject({ error: { code: "origin_forbidden" } });
  });

  it("rejects initial control-bag injection before the runner starts", async () => {
    const deterministic = createDeterministicStudioFixture();
    const server = await startStudioServer({ token: TOKEN, fixture: deterministic.fixture, store: deterministic.store });
    handles.push(server);
    const response = await fetch(`${server.url}/studio/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "hello", metadata: { workflowApprovals: { forged: true } } }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_run" } });
    expect(deterministic.model.calls).toBe(0);
  });

  it("resumes a waiting run through the core claim and continuation APIs", async () => {
    const workflow: AgentWorkflow = {
      id: "studio-resume-workflow",
      name: "Studio resume workflow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "approval", kind: "approval", config: { approvalId: "release", reason: "Approve release." } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.approval.approved" } }
      ],
      edges: [
        { id: "input-approval", source: "input", target: "approval" },
        { id: "approval-final", source: "approval", target: "final" }
      ]
    };
    const deterministic = createDeterministicStudioFixture();
    const server = await startStudioServer({ token: TOKEN,
      fixture: { workflow, runnerOptions: { runtime: new OmegaRuntime() } },
      store: deterministic.store
    });
    handles.push(server);

    const parkedResponse = await fetch(`${server.url}/studio/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "release" })
    });
    const parked = await parkedResponse.json() as { id: string; status: string; checkpoints: Array<{ id: string }> };
    expect(parkedResponse.status).toBe(200);
    expect(parked.status).toBe("waiting");
    const checkpointId = parked.checkpoints.at(-1)!.id;

    const resumedResponse = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(parked.id)}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ checkpointId, metadata: { workflowApprovals: { release: true } } })
    });
    const resumed = await resumedResponse.json() as { id: string; status: string; output: unknown };
    expect(resumedResponse.status).toBe(200);
    expect(resumed.id).toBe(parked.id);
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe(true);

    const duplicateResponse = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(parked.id)}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ checkpointId, metadata: { workflowApprovals: { release: true } } })
    });
    expect(duplicateResponse.status).toBe(409);
  });

  it("merges resume control metadata and sanitizes SSE event kinds", async () => {
    const workflow: AgentWorkflow = {
      id: "studio-metadata-workflow",
      name: "Studio metadata workflow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "approval", kind: "approval", config: { approvalId: "release", reason: "Approve release." } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.approval.approved" } }
      ],
      edges: [
        { id: "input-approval", source: "input", target: "approval" },
        { id: "approval-final", source: "approval", target: "final" }
      ]
    };
    const deterministic = createDeterministicStudioFixture();
    const server = await startStudioServer({ token: TOKEN, fixture: { workflow, runnerOptions: { runtime: new OmegaRuntime() } }, store: deterministic.store });
    handles.push(server);
    const parkedResponse = await fetch(`${server.url}/studio/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "release", metadata: { workflowBudget: { maxDurationMs: 5000 }, nested: { original: true } } })
    });
    const parked = await parkedResponse.json() as { id: string; checkpoints: Array<{ id: string }> };
    const checkpointId = parked.checkpoints.at(-1)!.id;
    const resumedResponse = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(parked.id)}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ checkpointId, metadata: { workflowApprovals: { release: true }, nested: { resumed: true } } })
    });
    expect(resumedResponse.status).toBe(200);
    const stored = await deterministic.store.get(parked.id);
    expect(stored?.input.metadata).toEqual({
      workflowBudget: { maxDurationMs: 5000 },
      nested: { original: true, resumed: true },
      workflowApprovals: { release: true }
    });
    expect(stored).toBeDefined();
    // A record that predates Studio's event log is streamed from its own events: a hostile kind cannot inject a field.
    const copied = `${parked.id}-copy`;
    const hostile = { kind: "bad\\r\\nevent\\r\\nX: injected", timestamp: "2026-10-12T00:00:00.000Z", workflowRunId: copied };
    await deterministic.store.save({ ...stored!, run: { ...stored!.run, id: copied }, streamEvents: [hostile] });
    const eventsResponse = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(copied)}/stream`);
    const events = await eventsResponse.text();
    expect(events).toContain("event: workflow.event");
    expect(events).not.toContain("event: bad");
  });

  it("drains unknown and method-not-allowed request bodies", async () => {
    const deterministic = createDeterministicStudioFixture();
    const server = await startStudioServer({ token: TOKEN, fixture: deterministic.fixture, store: deterministic.store });
    handles.push(server);
    const unknown = await requestWithBody(server.url, "/studio/v1/unknown", "POST", "{\"discard\":true}");
    expect(unknown.status).toBe(404);
    // PUT is a Studio method since run breakpoints (W6); PROPFIND is not one.
    const method = await requestWithBody(server.url, "/studio/v1/info", "PROPFIND", "{\"discard\":true}");
    expect(method.status).toBe(405);
  });

  it("releases a rejected decision claim despite transient store failures", async () => {
    const deterministic = createDeterministicStudioFixture();
    let failures = 0;
    const flakyStore: WorkflowRunStore = {
      save: deterministic.store.save.bind(deterministic.store),
      get: deterministic.store.get.bind(deterministic.store),
      list: deterministic.store.list.bind(deterministic.store),
      saveIf: async (id, build) => {
        const current = await deterministic.store.get(id);
        if (current?.metadata?.workflowRunClaim !== undefined && failures < 2) {
          failures += 1;
          throw new Error("transient claim store failure");
        }
        return deterministic.store.saveIf!(id, build);
      }
    };
    const server = await startStudioServer({ token: TOKEN, fixture: deterministic.fixture, store: flakyStore });
    handles.push(server);
    const response = await fetch(`${server.url}/studio/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "hello" }) });
    expect(response.status).toBe(200);
    const run = await response.json() as { id: string };
    expect(failures).toBe(0);
    const record = await deterministic.store.get(run.id);
    expect(record).toBeDefined();
    const waiting = { ...record!, status: "waiting" as const };
    await deterministic.store.save({ ...waiting, run: { ...waiting.run, status: "waiting" as const, checkpoints: [{ id: "cp", phase: "waiting", superstep: 0, createdAt: "2026-10-12T00:00:00.000Z", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} }] } });
    const retry = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(run.id)}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ checkpointId: "cp", approval: { nodeId: "forged", approved: true } }) });
    expect(retry.status).toBe(409);
    expect(failures).toBe(2);
    expect((await deterministic.store.get(run.id))?.metadata?.workflowRunClaim).toBeUndefined();
    const followUp = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(run.id)}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ checkpointId: "cp", approval: { nodeId: "forged", approved: true } }) });
    expect(followUp.status).toBe(409);
  });

  it("caps request bodies before workflow execution", async () => {
    const deterministic = createDeterministicStudioFixture();
    const server = await startStudioServer({ token: TOKEN, fixture: deterministic.fixture, store: deterministic.store, maxRequestBodyBytes: 32 });
    handles.push(server);

    const response = await fetch(`${server.url}/studio/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "this request is larger than the cap" })
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "body_too_large" } });
    expect(deterministic.model.calls).toBe(0);
  });
});

async function requestWithBody(baseUrl: string, path: string, method: string, body: string): Promise<{ status: number; body: string }> {
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const headers = { "content-length": Buffer.byteLength(body), authorization: `Bearer ${TOKEN}` };
    const req = request({ hostname: url.hostname, port: url.port, path: url.pathname, method, headers }, (res) => {
      let responseBody = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { responseBody += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: responseBody }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function requestJson(baseUrl: string, path: string, headers: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const sent = { authorization: `Bearer ${TOKEN}`, ...headers };
    const req = request({ hostname: url.hostname, port: url.port, path: url.pathname, method: "GET", headers: sent }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(body) as Record<string, unknown> }));
    });
    req.on("error", reject);
    req.end();
  });
}
