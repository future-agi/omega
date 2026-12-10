import { describe, expect, it } from "vitest";
import {
  NoopSandbox,
  OmegaRuntime,
  OpenApiHttpError,
  ProviderRegistry,
  ToolRegistry,
  importOpenApiTools,
  type JsonObject,
  type ModelProvider,
  type ModelResponse,
  type ToolCall,
  type ToolExecutionContext
} from "./index.js";

// Imported OpenAPI writes ask for approval at the runtime's default threshold, and a response outside
// 2xx is a failed tool call, not a successful result that says `ok: false` (known issue: "Imported
// OpenAPI writes run ungated, and HTTP errors read as success").

const document: JsonObject = {
  openapi: "3.1.0",
  info: { title: "Orders", version: "1.0.0" },
  servers: [{ url: "https://orders.example.test" }],
  paths: {
    "/orders": {
      get: { operationId: "listOrders", responses: { "200": { description: "ok" } } },
      post: {
        operationId: "createOrder",
        requestBody: { content: { "application/json": { schema: { type: "object" } } } },
        responses: { "201": { description: "created" } }
      }
    },
    "/orders/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      put: { operationId: "replaceOrder", responses: { "200": { description: "ok" } } },
      patch: { operationId: "updateOrder", responses: { "200": { description: "ok" } } },
      delete: { operationId: "deleteOrder", responses: { "204": { description: "gone" } } }
    }
  }
};

function recordingFetch(status = 200, body: unknown = { ok: true }) {
  const requests: string[] = [];
  const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${String(url)}`);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { requests, fetchStub };
}

function registryOf(options: Parameters<typeof importOpenApiTools>[1]): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of importOpenApiTools(document, options)) registry.register(tool);
  return registry;
}

const context = (): ToolExecutionContext => ({ runId: "run", agentId: "agent", sandbox: new NoopSandbox() }) as ToolExecutionContext;

class OneCall implements ModelProvider {
  readonly id = "openapi-write-gate";
  readonly supports = ["text"] as const;
  private turn = 0;
  constructor(private readonly call: ToolCall) {}
  async generate(): Promise<ModelResponse> {
    return this.turn++ === 0 ? { content: "", toolCalls: [this.call] } : { content: "Done." };
  }
}

async function runOneCall(call: ToolCall, fetchStub: typeof fetch): Promise<string[]> {
  const asked: string[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new OneCall(call)),
    tools: registryOf({ fetch: fetchStub }),
    approveTool: (request) => {
      asked.push(request.toolName);
      return { approved: false, reason: "Not now." };
    }
  });
  await runtime.run(
    { id: "orders", name: "Orders", instructions: "Manage orders.", model: "openapi-write-gate", tools: [call.name] },
    { input: "go" }
  );
  return asked;
}

describe("imported OpenAPI writes", () => {
  it("ask for approval at the default threshold before any request is sent", async () => {
    const { requests, fetchStub } = recordingFetch();
    const asked = await runOneCall({ id: "c1", name: "createOrder", arguments: { body: { sku: "A-1" } } }, fetchStub);
    expect(asked).toEqual(["createOrder"]);
    expect(requests).toEqual([]);
  });

  it("leave reads unasked", async () => {
    const { requests, fetchStub } = recordingFetch();
    const asked = await runOneCall({ id: "c1", name: "listOrders", arguments: {} }, fetchStub);
    expect(asked).toEqual([]);
    expect(requests).toEqual(["GET https://orders.example.test/orders"]);
  });

  it("carry an `always` approval policy for POST, PUT, PATCH and DELETE, which classifyOperation can replace", () => {
    const registry = registryOf({ fetch: recordingFetch().fetchStub });
    for (const name of ["createOrder", "replaceOrder", "updateOrder", "deleteOrder"]) {
      expect(registry.get(name)?.annotations?.approval?.mode, name).toBe("always");
    }
    expect(registry.get("listOrders")?.annotations?.approval?.mode).toBe("never");
    expect(registry.get("createOrder")?.annotations?.risk).toBe("medium");

    const trusted = registryOf({
      fetch: recordingFetch().fetchStub,
      classifyOperation: (operation) => (operation.method === "POST" ? { approval: { mode: "never" } } : undefined)
    });
    expect(trusted.get("createOrder")?.annotations?.approval?.mode).toBe("never");
  });
});

describe("imported OpenAPI responses outside 2xx", () => {
  it("fail the tool call, with the status and the body in its error", async () => {
    const { fetchStub } = recordingFetch(500, { error: "database unavailable" });
    const result = await registryOf({ fetch: fetchStub }).execute("listOrders", { callId: "r1" }, context());
    expect(result.ok).toBe(false);
    expect(result.content).toBeNull();
    expect(result.error).toBe('listOrders: HTTP 500 from GET https://orders.example.test/orders: {"error":"database unavailable"}');
  });

  it("throw an OpenApiHttpError that keeps the status, headers and body for direct callers", async () => {
    const { fetchStub } = recordingFetch(404, { error: "no such order" });
    const tool = registryOf({ fetch: fetchStub }).get("deleteOrder")!;
    const failure = await Promise.resolve(tool.execute({ path: { id: "o-9" } }, context())).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OpenApiHttpError);
    expect(failure).toMatchObject({ status: 404, body: { error: "no such order" } });
  });

  it("are returned as data, as before, with httpErrors: \"return\"", async () => {
    const { fetchStub } = recordingFetch(503, { error: "busy" });
    const result = await registryOf({ fetch: fetchStub, httpErrors: "return" }).execute("listOrders", { callId: "r2" }, context());
    expect(result.ok).toBe(true);
    expect(result.content).toMatchObject({ status: 503, ok: false, body: { error: "busy" } });
  });
});

describe("a paginated OpenAPI call whose page request throws", () => {
  // Every page links the next one; the request for page `failOn` throws instead of answering.
  function pagedFetch(failOn: number): typeof fetch {
    return (async (url: string | URL | Request) => {
      const page = Number(new URL(String(url)).searchParams.get("page") ?? "1");
      if (page === failOn) throw new Error(`connection reset on page ${page}`);
      return new Response(JSON.stringify({ data: [{ id: `o-${page}` }] }), {
        status: 200,
        headers: { "content-type": "application/json", link: `<https://orders.example.test/orders?page=${page + 1}>; rel="next"` }
      });
    }) as typeof fetch;
  }
  const paged = (failOn: number) => registryOf({ fetch: pagedFetch(failOn), pagination: { maxPages: 3, itemsJsonPath: "data" } });

  it("fails with the transport error and the page it failed on, not the first page's status", async () => {
    const result = await paged(2).execute("listOrders", { callId: "p1" }, context());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("listOrders: GET https://orders.example.test/orders failed on page 2: connection reset on page 2");
  });

  it("names page 1 when the first request throws, instead of reading HTTP 0", async () => {
    const result = await paged(1).execute("listOrders", { callId: "p2" }, context());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("listOrders: GET https://orders.example.test/orders failed on page 1: connection reset on page 1");
  });

  it("throws an OpenApiHttpError with status 0 whose body keeps the pages fetched before the failure", async () => {
    const tool = paged(2).get("listOrders")!;
    const failure = await Promise.resolve(tool.execute({}, context())).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OpenApiHttpError);
    expect(failure).toMatchObject({
      status: 0,
      body: { kind: "paginated", pageCount: 1, stopReason: "page-error", items: [{ id: "o-1" }] }
    });
  });
});
