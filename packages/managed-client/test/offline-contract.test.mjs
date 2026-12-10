// The client's offline contract: what it sends and how it reacts to each answer, against the fake server in
// offline-contract-server.mjs. Moved here from the cookbook recipe's test when the client left @omega/sdk.
// Keyless: no model, no network.
import assert from "node:assert/strict";
import { test } from "vitest";
import { OmegaClient, OmegaResponseValidationError, isOmegaApiError } from "../src/client.ts";
import {
  API_KEY,
  BASE_URL,
  compileRoutes,
  createClient,
  createFakeOmegaServer,
  json,
  matchRoute,
  runContractTour,
  workspaceEvents
} from "./offline-contract-server.mjs";

test("the route table is data: 43 resources, and runs includes interrupt and continueRun", async () => {
  const { report } = await runContractTour();
  assert.equal(report.routeTable.resources, 43);
  assert.equal(report.routeTable.routes, compileRoutes().length);
  assert.ok(report.routeTable.routes > 300, `expected the full table, got ${report.routeTable.routes} routes`);
  assert.deepEqual(report.routeTable.steer, { method: "POST", path: "/workspace/conversations/:id/messages" });
  for (const verb of ["create", "list", "get", "stream", "steer", "interrupt", "continueRun", "cancel"]) {
    assert.ok(report.routeTable.runsVerbs.includes(verb), `runs.${verb} is missing`);
  }
  // The compiled table routes a concrete path back to its verb and names the parameter.
  const routes = compileRoutes();
  assert.deepEqual(matchRoute(routes, "POST", "/workspace/conversations/conv_7/interrupt"), { key: "runs.interrupt", params: { id: "conv_7" } });
  assert.deepEqual(matchRoute(routes, "GET", "/workspace/conversations"), { key: "runs.list", params: {} });
  assert.equal(matchRoute(routes, "GET", "/no/such/route"), undefined);
});

test("a lost create is retried by the caller with its own key, and the server replays the run instead of creating a second", async () => {
  const { report, server } = await runContractTour();
  assert.equal(report.create.attempts, 2);
  assert.deepEqual(report.create.firstError, { status: 503, message: "gateway timeout after the run was created" });
  assert.equal(report.create.runId, "conv_1");
  assert.equal(report.create.replayed, true);
  assert.equal(report.create.runsOnServer, 1);
  assert.match(report.create.requestId, /^req_\d+$/);

  // The wire: two POSTs, both with the bearer key, a JSON body and the caller's idempotency key.
  const creates = server.requests.filter((request) => request.route === "runs.create");
  assert.equal(creates.length, 2);
  for (const request of creates) {
    assert.equal(request.method, "POST");
    assert.equal(request.path, "/workspace/conversations");
    assert.equal(request.authorization, `Bearer ${API_KEY}`);
    assert.equal(request.contentType, "application/json");
    assert.equal(request.idempotencyKey, "weekly-report-2026-39");
    assert.deepEqual(request.body, { input: "Draft the weekly report", title: "Weekly report" });
  }
});

test("runs.create never retries on its own, even when asked to", async () => {
  const server = createFakeOmegaServer();
  const client = createClient(server, { maxRetries: 5 });
  server.onNext("runs.create", () => json(503, { message: "busy" }, { "retry-after": "0" }));
  await assert.rejects(
    client.runs.create({ input: "hello" }, { maxRetries: 5 }),
    (error) => isOmegaApiError(error, 503) && error.path === "/workspace/conversations"
  );
  assert.equal(server.requests.length, 1);
  // With no key from the caller, the client still sends one (a fresh UUID per logical call).
  assert.match(server.requests[0].idempotencyKey, /^[0-9a-f-]{36}$/);
});

test("a transient 503 on steer is retried after Retry-After with the same auto-generated key, and applied once", async () => {
  const { report, server } = await runContractTour();
  assert.deepEqual(report.steer, { requests: 2, distinctKeys: 1, message: "Add the incident count.", messagesOnServer: 2 });
  const [first, second] = server.requests.filter((request) => request.route === "runs.steer");
  assert.equal(first.idempotencyKey, second.idempotencyKey);
  assert.match(first.idempotencyKey, /^[0-9a-f-]{36}$/);
  assert.equal(first.path, "/workspace/conversations/conv_1/messages");
  assert.deepEqual(second.body, { input: "Add the incident count." });
});

test("the event stream parses into typed frames; only durable frames carry an id", async () => {
  const { report } = await runContractTour();
  assert.deepEqual(report.stream.frames, [
    { id: 1, type: "status" },
    { id: null, type: "message_delta" },
    { id: 3, type: "message_complete" },
    { id: 4, type: "done" }
  ]);
  assert.equal(report.stream.reply, "Received 2 message(s). Report drafted.");
});

test("a stream frame with another schemaVersion is rejected, not parsed best-effort", async () => {
  const server = createFakeOmegaServer();
  const client = createClient(server);
  server.onNext("runs.stream", () => {
    const events = workspaceEvents("conv_9", "hi", { schemaVersion: "omega-workspace/v2" });
    const body = events.map((event) => `event: ${event.type}\nid: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  await assert.rejects(async () => {
    for await (const frame of client.runs.streamEvents("conv_9")) assert.fail(`parsed ${frame.event.type}`);
  }, (error) => error instanceof OmegaResponseValidationError && /schemaVersion is unsupported/.test(error.message));
});

test("errors are typed: 404 carries status, method, path and the server's message", async () => {
  const { report } = await runContractTour();
  assert.deepEqual(report.errors.notFound, {
    isOmegaApiError: true,
    status: 404,
    method: "GET",
    path: "/workspace/conversations/conv_404",
    message: "conversation conv_404 not found"
  });
});

test("credentials.list validates a 2xx body; runs.get does not", async () => {
  const { report } = await runContractTour();
  assert.equal(report.errors.malformedCredentials.validationError, true);
  assert.match(report.errors.malformedCredentials.message, /response\.totallyWrong is not part of the public contract/);
  assert.deepEqual(report.errors.malformedRunPassedThrough, { totallyWrong: true });
});

test("without baseUrl the client reads OMEGA_BASE_URL, then falls back to http://127.0.0.1:4000", () => {
  const saved = process.env.OMEGA_BASE_URL;
  try {
    const fetch = async () => json(200, {});
    process.env.OMEGA_BASE_URL = "https://from-env.example.invalid/";
    assert.equal(new OmegaClient({ fetch }).apiBaseUrl(), "https://from-env.example.invalid");
    delete process.env.OMEGA_BASE_URL;
    assert.equal(new OmegaClient({ fetch }).apiBaseUrl(), "http://127.0.0.1:4000");
    assert.equal(new OmegaClient({ fetch, baseUrl: `${BASE_URL}/` }).apiBaseUrl(), BASE_URL);
  } finally {
    if (saved === undefined) delete process.env.OMEGA_BASE_URL;
    else process.env.OMEGA_BASE_URL = saved;
  }
});
