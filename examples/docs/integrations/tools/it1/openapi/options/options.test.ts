// OmegaApiToolsOptions and its nested policies against the local shop server: each test checks
// what the server received, or what the tool returned, for each option.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenApiHttpError, apiTools, type OpenApiRetryPolicy, type ToolExecutionContext } from "@omega/core";
import { SHOP_API } from "../shop-api.ts";
import { startShopServer } from "../shop-server.ts";
import { main as credentials } from "./credentials.ts";
import { main as endpoint } from "./endpoint.ts";
import { main as viaFetch } from "./fetch.ts";
import { main as pagination } from "./pagination.ts";
import { main as responses } from "./responses.ts";
import { main as retry } from "./retry.ts";
import { main as retryWrites } from "./retry-writes.ts";
import { main as selectAndClassify } from "./select-and-classify.ts";

const context = {} as ToolExecutionContext;

test("serverVariables fill the server URL; namePrefix and defaultHeaders apply to every tool", async () => {
  const server = await startShopServer();
  try {
    const { names, reply, direct } = await endpoint(server.port, context);
    assert.deepEqual(names, ["shop_getOrder", "shop_cancelOrder", "shop_listOrders", "shop_createOrder", "shop_getLabel", "shop_dailyReport", "shop_status"]);
    assert.deepEqual((reply as { status: number; body: unknown }).body, { status: "ok" });
    assert.equal(server.requests[0]!.url, "/v1/status");
    assert.equal(server.requests[0]!.headers["user-agent"], "billing-agent/2.1");
    assert.equal(server.requests[0]!.headers.authorization, undefined, "status has security: [], so no credential is sent");
    assert.equal(direct, 7);
  } finally {
    await server.close();
  }
});

test("credentials: an env binding, a literal, a custom prefix, and a missing credential", async () => {
  const server = await startShopServer();
  try {
    assert.deepEqual(await credentials(server.baseUrl, context), {
      fromEnv: "200",
      literal: "200",
      ownPrefix: "200",
      missing: 'Missing OpenAPI credentials for required auth scheme(s): bearerAuth. Pass credentials: { "bearerAuth": { env: "YOUR_VARIABLE" } } to apiTools.'
    });
    assert.deepEqual(server.requests.map((request) => request.headers.authorization), [
      "Bearer sk-from-env",
      "Bearer sk-literal",
      "Token sk-1"
    ]);
  } finally {
    await server.close();
  }
});

test("maxResponseTextChars and maxResponseBinaryBytes cut the body; timeoutMs fails a slow request", async () => {
  const fast = await startShopServer();
  const slow = await startShopServer({ delayMs: 2_000 });
  try {
    const { report, label } = await responses(fast.baseUrl, context);
    const body = (report as { body: Record<string, unknown> }).body;
    assert.equal(body.kind, "text");
    assert.equal(body.truncated, true);
    assert.equal(body.chars, 60);
    assert.equal((body.preview as string).length, 60);
    const image = (label as { body: Record<string, unknown> }).body;
    assert.deepEqual({ ...image, preview: undefined }, {
      kind: "binary", contentType: "image/png", bytes: 2048, truncated: true, maxBytes: 1024,
      previewBytes: 1024, previewEncoding: "base64", preview: undefined
    });
    await assert.rejects(responses(slow.baseUrl, context), /OpenAPI request timed out after 500ms|timed out after 500ms/);
  } finally {
    await fast.close();
    await slow.close();
  }
});

test("retry: two 503s then a 200 is one successful call; without retry the 503 fails the call", async () => {
  const flaky = await startShopServer({ failures: 2 });
  const once = await startShopServer({ failures: 1 });
  const tooLong = await startShopServer({ failures: 1, retryAfterSeconds: 10 });
  try {
    const reply = (await retry(flaky.baseUrl, context)) as { status: number; ok: boolean };
    assert.deepEqual([reply.status, reply.ok], [200, true]);
    assert.equal(flaky.requests.length, 3);

    const [status] = apiTools(SHOP_API, { baseUrl: once.baseUrl, includeOperation: (o) => o.operationId === "status" });
    await assert.rejects(Promise.resolve(status!.execute({}, context)), (error: OpenApiHttpError) => {
      assert.ok(error instanceof OpenApiHttpError, "an HTTP error fails the call");
      assert.deepEqual([error.status, error.body], [503, { error: "busy" }]);
      return true;
    });

    await assert.rejects(Promise.resolve(retry(tooLong.baseUrl, context)), (error: OpenApiHttpError) => {
      assert.equal(error.status, 503, "a Retry-After longer than maxRetryDelayMs is not waited for");
      return true;
    });
    assert.equal(tooLong.requests.length, 1);
  } finally {
    await flaky.close();
    await once.close();
    await tooLong.close();
  }
});

test("respectRetryAfter: false ignores the header and retries after the backoff delay", async () => {
  const server = await startShopServer({ failures: 1, retryAfterSeconds: 10 });
  try {
    const [status] = apiTools(SHOP_API, {
      baseUrl: server.baseUrl,
      includeOperation: (operation) => operation.operationId === "status",
      retry: { attempts: 2, retryDelayMs: 50, maxRetryDelayMs: 1_000, respectRetryAfter: false }
    });
    const started = Date.now();
    const reply = (await status!.execute({}, context)) as { status: number };
    assert.equal(reply.status, 200);
    assert.equal(server.requests.length, 2);
    assert.ok(Date.now() - started < 5_000, "the 10 s Retry-After was not waited for");
  } finally {
    await server.close();
  }
});

test("retryOnMethods and retryOnNetworkError: a dropped POST is sent again only when both allow it", async () => {
  const retried = await startShopServer({ dropFirstPost: true });
  const byDefault = await startShopServer({ dropFirstPost: true });
  const noNetworkRetry = await startShopServer({ dropFirstPost: true });
  try {
    const created = (await retryWrites(retried.baseUrl, context)) as { status: number; body: { id: string } };
    assert.deepEqual([created.status, created.body.id], [201, "A-4"]);
    assert.deepEqual(retried.requests.map((request) => request.method), ["POST", "POST"]);

    const createOrder = (baseUrl: string, retry: OpenApiRetryPolicy) =>
      apiTools(SHOP_API, { baseUrl, credentials: { bearerAuth: "sk-demo" }, retry })
        .find((tool) => tool.name === "createOrder")!
        .execute({ body: { sku: "mug", qty: 1 } }, context);
    // The default methods leave POST out: the dropped request is not sent again.
    await assert.rejects(async () => createOrder(byDefault.baseUrl, { attempts: 2, retryDelayMs: 50 }), /fetch failed/);
    assert.equal(byDefault.requests.length, 1);
    // POST allowed, but no retry without a response.
    const noRetry = { attempts: 2, retryDelayMs: 50, retryOnMethods: ["POST"], retryOnNetworkError: false };
    await assert.rejects(async () => createOrder(noNetworkRetry.baseUrl, noRetry), /fetch failed/);
    assert.equal(noNetworkRetry.requests.length, 1);
  } finally {
    await retried.close();
    await byDefault.close();
    await noNetworkRetry.close();
  }
});

test("pagination: by cursor, Link header and next URL; the document extension; enabled: false; a dropped policy", async () => {
  const server = await startShopServer();
  try {
    const result = await pagination(server.baseUrl, context);
    const { byCursor, byLink } = result;
    const cursor = (byCursor as { body: Record<string, unknown> }).body;
    assert.equal(cursor.kind, "paginated");
    assert.equal(cursor.pageCount, 3);
    assert.deepEqual((cursor.items as { id: string }[]).map((item) => item.id), ["A-3", "A-2", "A-1"]);
    assert.equal(cursor.truncated, false);
    const link = (byLink as { body: Record<string, unknown> }).body;
    assert.equal(link.pageCount, 2);
    assert.deepEqual((link.items as { id: string }[]).map((item) => item.id), ["A-3", "A-2"]);
    assert.equal(link.truncated, true);
    assert.equal(link.stopReason, "max-pages");
    const byUrl = (result.byUrl as { body: Record<string, unknown> }).body;
    assert.equal(byUrl.pageCount, 3, "nextUrlJsonPath followed links.next");
    const fromDocument = (result.fromDocument as { body: Record<string, unknown> }).body;
    assert.equal(fromDocument.kind, "paginated", "the document's x-omega-pagination applies when the option gives none");
    assert.deepEqual((fromDocument.items as { id: string }[]).map((item) => item.id), ["A-3", "A-2", "A-1"]);
    const off = result.off as { body: Record<string, unknown> };
    assert.deepEqual(off.body.items, [{ id: "A-3", status: "processing" }], "enabled: false fetches one page");
    assert.equal(off.body.kind, undefined);
    const noNextPage = result.noNextPage as { body: Record<string, unknown> };
    assert.equal(noNextPage.body.kind, undefined, "a policy with no way to the next page is dropped");
    assert.deepEqual(server.requests.map((request) => request.url), [
      "/v1/orders", "/v1/orders?cursor=1", "/v1/orders?cursor=2", "/v1/orders", "/v1/orders?cursor=1",
      "/v1/orders", "/v1/orders?cursor=1", "/v1/orders?cursor=2",
      "/v1/orders", "/v1/orders?cursor=1", "/v1/orders?cursor=2",
      "/v1/orders", "/v1/orders"
    ]);
  } finally {
    await server.close();
  }
});

test("includeOperation drops DELETE; classifyOperation replaces createOrder's defaults", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const tools = selectAndClassify();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "getOrder    low    never   external-api",
    "listOrders  low    never   external-api",
    "createOrder high   always  orders",
    "getLabel    low    never   external-api",
    "dailyReport medium on-risk external-api",
    "status      low    never   external-api"
  ]);
  assert.equal(tools.some((tool) => tool.name === "cancelOrder"), false);
});

test("fetch sees every request", async () => {
  const server = await startShopServer();
  try {
    assert.deepEqual(await viaFetch(server.baseUrl, context), [`GET ${server.baseUrl}/status`]);
  } finally {
    await server.close();
  }
});

test("a run's metadata.openApiCredentials (or metadata.omega.openApiCredentials) overrides the configured credential", async () => {
  const server = await startShopServer();
  try {
    const tools = apiTools(SHOP_API, { baseUrl: server.baseUrl, credentials: { bearerAuth: "sk-app" } });
    const getOrder = tools.find((tool) => tool.name === "getOrder")!;
    await getOrder.execute({ path: { id: "A-1" } }, context);
    const perRun = { metadata: { openApiCredentials: { bearerAuth: "sk-user-7" } } } as unknown as ToolExecutionContext;
    await getOrder.execute({ path: { id: "A-1" } }, perRun);
    // metadata.omega.openApiCredentials is read when metadata.openApiCredentials is absent.
    const nested = { metadata: { omega: { openApiCredentials: { bearerAuth: "sk-user-8" } } } } as unknown as ToolExecutionContext;
    await getOrder.execute({ path: { id: "A-1" } }, nested);
    const both = {
      metadata: { openApiCredentials: { bearerAuth: "sk-user-9" }, omega: { openApiCredentials: { bearerAuth: "sk-ignored" } } }
    } as unknown as ToolExecutionContext;
    await getOrder.execute({ path: { id: "A-1" } }, both);
    assert.deepEqual(server.requests.map((request) => request.headers.authorization), [
      "Bearer sk-app", "Bearer sk-user-7", "Bearer sk-user-8", "Bearer sk-user-9"
    ]);
    await assert.rejects(async () => getOrder.execute({ path: { id: "A-1" }, query: { debug: "1" } }, context), /Unexpected OpenAPI query parameter: debug/);
  } finally {
    await server.close();
  }
});

test("a header parameter or a credential replaces a default header of the same name", async () => {
  const server = await startShopServer();
  try {
    const listOrders = apiTools(SHOP_API, {
      baseUrl: server.baseUrl,
      defaultHeaders: { authorization: "Bearer from-defaults", "x-request-id": "from-defaults", "x-team": "billing" },
      credentials: { bearerAuth: "sk-demo" }
    }).find((tool) => tool.name === "listOrders")!;
    await listOrders.execute({ header: { "x-request-id": "req-42" } }, context);
    const sent = server.requests[0]!.headers;
    assert.equal(sent.authorization, "Bearer sk-demo", "the credential wins over the default");
    assert.equal(sent["x-request-id"], "req-42", "the header parameter wins over the default");
    assert.equal(sent["x-team"], "billing", "other defaults are kept");
  } finally {
    await server.close();
  }
});
