// The fake managed server the offline contract test (offline-contract.test.ts) drives the client with.
//
// Moved here from the cookbook recipe "contract-test the typed Omega client offline" when the client left
// @omega/sdk: the recipe went with the public client, and its assertions stay with the code they prove.
// It builds a fake server from the route table (`OMEGA_CLIENT_SURFACE`, which is data) and walks the
// parts of the contract that matter in production: auth, idempotency keys, which calls retry, typed
// errors, response validation and the event stream. No model and no network.
//
// Plain JavaScript, as the recipe was: the package's tsc build (src/**) never reads this directory, and
// vitest loads the client's TypeScript source directly.
import {
  OMEGA_CLIENT_SURFACE,
  OMEGA_WORKSPACE_SCHEMA_VERSION,
  OmegaClient,
  OmegaResponseValidationError,
  isOmegaApiError,
  resolveOmegaClientRoute
} from "../src/client.ts";

export const BASE_URL = "https://omega.example.invalid";
export const API_KEY = "omg_test_key";

// 1. The route table is data. Compile every `resource.verb` route into a matcher, so the fake server
//    below speaks exactly the paths the client dispatches on. A path parameter (`:id`) matches one segment.
export function compileRoutes(surface = OMEGA_CLIENT_SURFACE) {
  const routes = [];
  for (const [resource, verbs] of Object.entries(surface)) {
    for (const [verb, spec] of Object.entries(verbs)) {
      const params = [...spec.path.matchAll(/:([A-Za-z]+)/g)].map((match) => match[1]);
      const pattern = new RegExp(`^${spec.path.replace(/:[A-Za-z]+/g, "([^/]+)")}$`);
      routes.push({ key: `${resource}.${verb}`, method: spec.method, path: spec.path, params, pattern });
    }
  }
  return routes;
}

/** The route a request hits, preferring the most specific one (fewest path parameters). */
export function matchRoute(routes, method, pathname) {
  const hits = routes
    .filter((route) => route.method === method && route.pattern.test(pathname))
    .sort((left, right) => left.params.length - right.params.length);
  if (hits.length === 0) return undefined;
  const values = hits[0].pattern.exec(pathname).slice(1).map(decodeURIComponent);
  return { key: hits[0].key, params: Object.fromEntries(hits[0].params.map((name, index) => [name, values[index]])) };
}

// 2. A fake managed server: a `fetch` you inject into the client. It records every request, answers a
//    few routes the way the typed responses say a server does, replays a mutation it has already
//    applied under the same Idempotency-Key, and lets a test script the next answer for any route.
export function createFakeOmegaServer({ routes = compileRoutes() } = {}) {
  const requests = [];
  const runs = new Map(); // conversation id -> { conversation, messages }
  const applied = new Map(); // idempotency key -> { status, body } of the mutation it applied
  const overrides = new Map(); // route key -> [(request, next) => Response]
  const now = () => "2026-09-24T09:00:00.000Z";

  const handlers = {
    "runs.create": ({ body }) => {
      const id = `conv_${runs.size + 1}`;
      const conversation = { id, title: body.title ?? body.input.slice(0, 40), status: "active", mode: body.mode ?? "agent", createdAt: now(), updatedAt: now(), costUsd: 0, tokens: 0 };
      const firstMessage = { id: `${id}_m1`, conversationId: id, role: "user", text: body.input, at: now() };
      runs.set(id, { conversation, messages: [firstMessage] });
      return json(201, { schemaVersion: OMEGA_WORKSPACE_SCHEMA_VERSION, generatedAt: now(), conversation, firstMessage });
    },
    "runs.list": () =>
      json(200, { schemaVersion: OMEGA_WORKSPACE_SCHEMA_VERSION, generatedAt: now(), conversations: [...runs.values()].map((run) => run.conversation) }),
    "runs.get": ({ params }) => {
      const run = runs.get(params.id);
      if (run === undefined) return json(404, { error: "not_found", message: `conversation ${params.id} not found` });
      return json(200, { schemaVersion: OMEGA_WORKSPACE_SCHEMA_VERSION, generatedAt: now(), conversation: run.conversation, messages: run.messages, receipts: [], artifacts: [], memoryWrites: [] });
    },
    "runs.steer": ({ params, body }) => {
      const run = runs.get(params.id);
      if (run === undefined) return json(404, { error: "not_found", message: `conversation ${params.id} not found` });
      const message = { id: `${params.id}_m${run.messages.length + 1}`, conversationId: params.id, role: "user", text: body.input, at: now() };
      run.messages.push(message);
      return json(200, { message, duplicate: false });
    },
    "runs.stream": ({ params }) => {
      const run = runs.get(params.id);
      if (run === undefined) return json(404, { error: "not_found", message: `conversation ${params.id} not found` });
      return sse(workspaceEvents(params.id, `Received ${run.messages.length} message(s). Report drafted.`));
    }
  };

  async function fetch(url, init = {}) {
    const { pathname } = new URL(String(url));
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const route = matchRoute(routes, method, pathname);
    const request = {
      method,
      path: pathname,
      route: route?.key,
      authorization: headers.get("authorization"),
      idempotencyKey: headers.get("idempotency-key"),
      contentType: headers.get("content-type"),
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      params: route?.params ?? {}
    };
    requests.push(request);
    const next = async () => {
      if (request.idempotencyKey !== null && applied.has(request.idempotencyKey)) {
        const stored = applied.get(request.idempotencyKey);
        return json(stored.status, stored.body, { "x-omega-idempotent-replayed": "true" });
      }
      const handler = route === undefined ? undefined : handlers[route.key];
      const response = handler === undefined
        ? json(route === undefined ? 404 : 501, { message: `fake server: no handler for ${method} ${pathname}` })
        : handler(request);
      if (request.idempotencyKey !== null && response.ok && method !== "GET") {
        applied.set(request.idempotencyKey, { status: response.status, body: await response.clone().json() });
      }
      return response;
    };
    const override = overrides.get(route?.key)?.shift();
    const response = override === undefined ? await next() : await override(request, next);
    response.headers.set("x-omega-request-id", `req_${requests.length}`);
    return response;
  }

  return {
    fetch,
    requests,
    runs,
    /** Answer the next request to `routeKey` with `(request, next) => Response`; `next()` runs the normal handler. */
    onNext(routeKey, respond) {
      overrides.set(routeKey, [...(overrides.get(routeKey) ?? []), respond]);
    }
  };
}

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function sse(events) {
  // Durable events carry an `id` equal to their `seq`; `message_delta` is ephemeral and carries none.
  const text = events
    .map((event) => `event: ${event.type}\n${event.type === "message_delta" ? "" : `id: ${event.seq}\n`}data: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A run's workspace events, in the strict `omega-workspace/v1` shape the client validates. */
export function workspaceEvents(conversationId, reply, { schemaVersion = OMEGA_WORKSPACE_SCHEMA_VERSION } = {}) {
  const base = { schemaVersion, conversationId, at: "2026-09-24T09:00:01.000Z" };
  const messageId = `${conversationId}_reply`;
  return [
    { ...base, seq: 1, type: "status", status: "active" },
    { ...base, seq: 2, type: "message_delta", messageId, role: "agent", delta: reply },
    { ...base, seq: 3, type: "message_complete", message: { id: messageId, conversationId, role: "agent", text: reply, at: base.at } },
    { ...base, seq: 4, type: "done" }
  ];
}

// 3. The client under test. Always pass `baseUrl`: without it the client reads OMEGA_BASE_URL, and
//    in Node, with that unset, it falls back to http://127.0.0.1:4000.
export function createClient(server, options = {}) {
  return new OmegaClient({ baseUrl: BASE_URL, apiKey: API_KEY, fetch: server.fetch, ...options });
}

// 4. Create a run whose response is lost. `runs.create` never retries (a lost response may mean the run
//    exists), so the caller supplies its own idempotency key and retries with it; the server replays
//    the run it already created instead of starting a second one.
export async function createRunSafely(client, body, idempotencyKey) {
  try {
    return { attempts: 1, created: await client.runs.create(body, { idempotencyKey }).withResponse() };
  } catch (error) {
    if (!isOmegaApiError(error) || error.status < 500) throw error;
    const created = await client.runs.create(body, { idempotencyKey }).withResponse();
    return { attempts: 2, firstError: { status: error.status, message: error.message }, created };
  }
}

// 5. The tour: each step scripts one server behaviour and records what the client did with it.
export async function runContractTour() {
  const server = createFakeOmegaServer();
  const client = createClient(server);
  const report = {};

  report.routeTable = {
    resources: Object.keys(OMEGA_CLIENT_SURFACE).length,
    routes: compileRoutes().length,
    runsVerbs: Object.keys(OMEGA_CLIENT_SURFACE.runs),
    steer: resolveOmegaClientRoute("runs", "steer")
  };

  // The server creates the run, then the answer is lost on the way back (a 503 from a proxy, say).
  server.onNext("runs.create", async (request, next) => {
    await next();
    return json(503, { message: "gateway timeout after the run was created" });
  });
  const created = await createRunSafely(client, { input: "Draft the weekly report", title: "Weekly report" }, "weekly-report-2026-39");
  const runId = created.created.data.conversation.id;
  report.create = {
    attempts: created.attempts,
    firstError: created.firstError,
    runId,
    replayed: created.created.replayed,
    requestId: created.created.requestId,
    runsOnServer: server.runs.size
  };

  // A transient 503 on a follow-up message. `steer` may retry, so the client sends it again after
  // Retry-After (0 s here) with the same auto-generated idempotency key.
  server.onNext("runs.steer", () => json(503, { message: "busy" }, { "retry-after": "0" }));
  const steered = await client.runs.steer(runId, { input: "Add the incident count." });
  const steerRequests = server.requests.filter((request) => request.route === "runs.steer");
  report.steer = {
    requests: steerRequests.length,
    distinctKeys: new Set(steerRequests.map((request) => request.idempotencyKey)).size,
    message: steered.message.text,
    messagesOnServer: server.runs.get(runId).messages.length
  };

  // The run's event stream, parsed into typed frames.
  const frames = [];
  for await (const frame of client.runs.streamEvents(runId)) frames.push(frame);
  report.stream = {
    frames: frames.map((frame) => ({ id: frame.id ?? null, type: frame.event.type })),
    reply: frames.find((frame) => frame.event.type === "message_complete")?.event.message.text
  };

  // Typed errors, and which routes validate a 2xx body.
  report.errors = {};
  try {
    await client.runs.get("conv_404");
  } catch (error) {
    report.errors.notFound = { isOmegaApiError: isOmegaApiError(error, 404), status: error.status, method: error.method, path: error.path, message: error.message };
  }
  server.onNext("credentials.list", () => json(200, { totallyWrong: true }));
  try {
    await client.credentials.list();
  } catch (error) {
    report.errors.malformedCredentials = { validationError: error instanceof OmegaResponseValidationError, message: error.message };
  }
  server.onNext("runs.get", () => json(200, { totallyWrong: true }));
  report.errors.malformedRunPassedThrough = await client.runs.get(runId);

  report.requests = server.requests.length;
  return { report, server };
}
