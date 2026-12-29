import { describe, expect, it } from "vitest";
import {
  NoopSandbox,
  ToolRegistry,
  importOpenApiTools,
  type JsonObject,
  type OpenApiImportOptions,
  type ToolExecutionContext
} from "./index.js";

describe("OpenAPI tool importer", () => {
  it("imports operations as governed tools and executes HTTP requests", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchStub = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push({ url: String(url), init: init ?? {} });
      if (String(url).endsWith("/documents/doc%20123")) {
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "application/pdf" }
        });
      }
      if (String(url).endsWith("/documents/docx")) {
        return new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: { "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }
        });
      }
      return new Response(JSON.stringify({ ok: true, url: String(url) }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "session=secret",
          "x-session-token": "response-secret"
        }
      });
    };
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      defaultHeaders: { "x-omega": "test" },
      serverVariables: { region: "us" },
      credentials: {
        bearerAuth: { env: "CRM_BEARER_TOKEN" },
        apiKeyAuth: { value: "key-123" },
        customHttpAuth: { value: "custom-token" }
      },
      env: { CRM_BEARER_TOKEN: "token-abc" },
      fetch: fetchStub as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const schemas = registry.schemas();
    const getTool = registry.get("crm_getCustomer")!;
    const createTool = registry.get("crm_createCustomer")!;
    const createResult = await registry.execute(
      "crm_createCustomer",
      {
        callId: "create_1",
        body: {
          name: "Future AGI",
          profile: {
            tier: "enterprise"
          }
        }
      },
      toolContext()
    );
    const getResult = await registry.execute(
      "crm_getCustomer",
      {
        callId: "get_1",
        path: { customerId: "cust 123" },
        query: { include: ["needs", "revenue"] }
      },
      toolContext()
    );
    const overrideResult = await registry.execute(
      "crm_getCustomer",
      {
        callId: "get_2",
        path: { customerId: "cust 456" }
      },
      toolContext({ openApiCredentials: { bearerAuth: { value: "runtime-token" } } })
    );
    await registry.execute(
      "crm_publicStatus",
      {
        callId: "status_1"
      },
      toolContext()
    );
    await registry.execute(
      "crm_optionalAuthStatus",
      {
        callId: "optional_status_1"
      },
      toolContext()
    );
    await registry.execute(
      "crm_createToken",
      {
        callId: "token_1",
        body: {
          grant_type: "client_credentials",
          scope: ["read", "write"]
        }
      },
      toolContext()
    );
    const uploadBlob = new Blob(["hello"], { type: "text/plain" });
    await registry.execute(
      "crm_uploadDocument",
      {
        callId: "upload_1",
        body: {
          upload: uploadBlob,
          metadata: { kind: "avatar" }
        }
      } as unknown as JsonObject,
      toolContext()
    );
    await registry.execute(
      "crm_customAuthStatus",
      {
        callId: "custom_auth_1"
      },
      toolContext()
    );
    const documentResult = await registry.execute(
      "crm_downloadDocument",
      {
        callId: "download_1",
        path: { documentId: "doc 123" }
      },
      toolContext()
    );
    const docxResult = await registry.execute(
      "crm_downloadDocument",
      {
        callId: "download_2",
        path: { documentId: "docx" }
      },
      toolContext()
    );

    expect(tools.map((tool) => tool.name)).toEqual([
      "crm_getCustomer",
      "crm_createCustomer",
      "crm_publicStatus",
      "crm_optionalAuthStatus",
      "crm_createToken",
      "crm_uploadDocument",
      "crm_customAuthStatus",
      "crm_downloadDocument",
      "crm_adminSecrets"
    ]);
    expect(getTool.annotations?.risk).toBe("low");
    expect(getTool.annotations?.approval?.mode).toBe("never");
    expect(getTool.annotations?.auth?.[0]?.type).toBe("http");
    expect(registry.get("crm_adminSecrets")?.annotations?.risk).toBe("high");
    expect(registry.get("crm_adminSecrets")?.annotations?.approval?.mode).toBe("on-risk");
    expect(registry.get("crm_publicStatus")?.annotations?.auth).toEqual([]);
    expect(schemas[0]?.metadata?.annotations).toBeTruthy();
    expect(schemas[0]?.inputSchema.additionalProperties).toBe(false);
    expect((schemas[0]?.inputSchema.properties as JsonObject).path).toBeTruthy();
    expect(JSON.stringify(schemas)).not.toContain("token-abc");
    expect(JSON.stringify(schemas)).not.toContain("key-123");
    const createBodySchema = (createTool.inputSchema.properties as JsonObject).body as JsonObject;
    const createProperties = createBodySchema.properties as JsonObject;
    const profileSchema = createProperties.profile as JsonObject;
    expect((profileSchema.properties as JsonObject).tier).toEqual({ type: "string" });
    expect((profileSchema.properties as JsonObject).internalScore).toBeUndefined();
    expect(createResult.metadata?.annotations).toBeTruthy();
    expect((createResult.content as JsonObject).headers).toMatchObject({
      "set-cookie": "[redacted]",
      "x-session-token": "[redacted]"
    });
    expect(getResult.ok).toBe(true);
    expect(overrideResult.ok).toBe(true);
    expect(documentResult.content).toMatchObject({
      body: {
        kind: "binary",
        contentType: "application/pdf",
        bytes: 4,
        encoding: "base64",
        data: "AQIDBA=="
      }
    });
    expect(docxResult.content).toMatchObject({
      body: {
        kind: "binary",
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        bytes: 3,
        encoding: "base64",
        data: "CQgH"
      }
    });
    expect(requests[0]?.url).toBe("https://us.api.example.test/v1/customers");
    expect(requests[0]?.init.method).toBe("POST");
    expect(requests[0]?.init.body).toBe(JSON.stringify({ name: "Future AGI", profile: { tier: "enterprise" } }));
    expect((requests[0]?.init.headers as Headers).get("content-type")).toBe("application/json");
    expect((requests[0]?.init.headers as Headers).get("x-api-key")).toBe("key-123");
    expect((requests[0]?.init.headers as Headers).get("authorization")).toBeNull();
    expect(requests[1]?.url).toBe("https://us.api.example.test/v1/customers/cust%20123?include=needs&include=revenue");
    expect(requests[1]?.init.method).toBe("GET");
    expect((requests[1]?.init.headers as Headers).get("authorization")).toBe("Bearer token-abc");
    expect((requests[1]?.init.headers as Headers).get("x-api-key")).toBeNull();
    expect(requests[2]?.url).toBe("https://us.api.example.test/v1/customers/cust%20456");
    expect((requests[2]?.init.headers as Headers).get("authorization")).toBe("Bearer runtime-token");
    expect(requests[3]?.url).toBe("https://us.api.example.test/v1/status");
    expect((requests[3]?.init.headers as Headers).get("authorization")).toBeNull();
    expect((requests[3]?.init.headers as Headers).get("x-api-key")).toBeNull();
    expect(requests[4]?.url).toBe("https://us.api.example.test/v1/optional-auth");
    expect((requests[4]?.init.headers as Headers).get("authorization")).toBe("Bearer token-abc");
    expect(requests[5]?.url).toBe("https://us.api.example.test/v1/oauth/token");
    expect(requests[5]?.init.body?.toString()).toBe("grant_type=client_credentials&scope=read&scope=write");
    expect((requests[5]?.init.headers as Headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(requests[6]?.url).toBe("https://us.api.example.test/v1/uploads");
    expect((requests[6]?.init.headers as Headers).get("content-type")).toBeNull();
    const uploadBody = requests[6]?.init.body as FormData;
    expect(uploadBody.get("upload")).toBeInstanceOf(Blob);
    expect(uploadBody.get("metadata")).toBe(JSON.stringify({ kind: "avatar" }));
    expect(requests[7]?.url).toBe("https://us.api.example.test/v1/custom-auth");
    expect((requests[7]?.init.headers as Headers).get("authorization")).toBe("custom-token");
    expect(requests[8]?.url).toBe("https://us.api.example.test/v1/documents/doc%20123");
    expect(requests[9]?.url).toBe("https://us.api.example.test/v1/documents/docx");
  });

  it("retries transient idempotent API failures according to retry policy", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      credentials: { bearerAuth: "token" },
      retry: { attempts: 2, retryDelayMs: 0 },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        if (requests.length === 1) {
          return new Response("try again", { status: 503, headers: { "content-type": "text/plain" } });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute(
      "crm_getCustomer",
      {
        callId: "retry_1",
        path: { customerId: "cust 123" }
      },
      toolContext()
    );

    expect(result.ok).toBe(true);
    expect(result.content).toMatchObject({
      status: 200,
      ok: true,
      body: { ok: true }
    });
    expect(requests).toHaveLength(2);
  });

  it("does not retry mutating API calls unless explicitly configured for that method", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      credentials: { apiKeyAuth: "key-123" },
      retry: { attempts: 3, retryDelayMs: 0 },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response("busy", { status: 503, headers: { "content-type": "text/plain" } });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute(
      "crm_createCustomer",
      {
        callId: "post_retry_1",
        body: { name: "Future AGI" }
      },
      toolContext()
    );

    // The last response is outside 2xx, so the call fails with its status and body.
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^crm_createCustomer: HTTP 503 from POST .*: busy$/);
    expect(requests).toHaveLength(1);
  });

  it("regenerates form request bodies when mutating retries are explicitly enabled", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      retry: { attempts: 2, retryDelayMs: 0, retryOnMethods: ["POST"] },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        if (requests.length === 1) {
          return new Response("busy", { status: 503, headers: { "content-type": "text/plain" } });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const uploadBlob = new Blob(["hello"], { type: "text/plain" });
    const result = await registry.execute(
      "crm_uploadDocument",
      {
        callId: "form_retry_1",
        body: {
          upload: uploadBlob,
          metadata: { kind: "avatar" }
        }
      } as unknown as JsonObject,
      toolContext()
    );

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.init.body).not.toBe(requests[1]?.init.body);
    expect((requests[1]?.init.body as FormData).get("upload")).toBeInstanceOf(Blob);
  });

  it("does not violate long retry-after delays by retrying early", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      credentials: { bearerAuth: "token" },
      retry: { attempts: 2, retryDelayMs: 0, maxRetryDelayMs: 5, respectRetryAfter: true },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response("wait", {
          status: 429,
          headers: {
            "content-type": "text/plain",
            "retry-after": "60"
          }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute(
      "crm_getCustomer",
      {
        callId: "retry_after_1",
        path: { customerId: "cust 123" }
      },
      toolContext()
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^crm_getCustomer: HTTP 429 from GET .*: wait$/);
    expect(requests).toHaveLength(1);
  });

  it("continues retries when response cleanup fails", async () => {
    let attempts = 0;
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      credentials: { bearerAuth: "token" },
      retry: { attempts: 2, retryDelayMs: 0 },
      fetch: (async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            status: 503,
            ok: false,
            headers: new Headers({ "content-type": "text/plain" }),
            body: {
              cancel: async () => {
                throw new Error("cleanup failed");
              }
            }
          } as unknown as Response;
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute(
      "crm_getCustomer",
      {
        callId: "retry_cleanup_1",
        path: { customerId: "cust 123" }
      },
      toolContext()
    );

    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
  });

  it("aborts slow API calls with the configured timeout", async () => {
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      timeoutMs: 5,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("crm_publicStatus", { callId: "timeout_1" }, toolContext());

    expect(result.ok).toBe(false);
    expect(result.error).toContain("timed out");
  });

  it("aborts slow response bodies with the configured timeout", async () => {
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      timeoutMs: 5,
      fetch: (async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial"));
        }
      }), {
        status: 200,
        headers: { "content-type": "text/plain" }
      })) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("crm_publicStatus", { callId: "body_timeout_1" }, toolContext());

    expect(result.ok).toBe(false);
    expect(result.error).toContain("response body timed out");
  });

  it("uses one cumulative deadline for streamed response bodies", async () => {
    const encoder = new TextEncoder();
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      timeoutMs: 5,
      maxResponseTextChars: 20,
      fetch: (async () => new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 2));
          controller.enqueue(encoder.encode("x"));
        }
      }), {
        status: 200,
        headers: { "content-type": "text/plain" }
      })) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("crm_publicStatus", { callId: "body_deadline_1" }, toolContext());

    expect(result.ok).toBe(false);
    expect(result.error).toContain("response body timed out");
  });

  it("does not buffer unreadable bodies without a content length", async () => {
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      fetch: (async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ "content-type": "text/plain" }),
        body: null,
        text: async () => {
          throw new Error("should not buffer unreadable body");
        }
      }) as unknown as Response) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("crm_publicStatus", { callId: "no_stream_1" }, toolContext());

    expect(result.ok).toBe(true);
    expect(result.content).toMatchObject({
      status: 200,
      body: {
        kind: "text",
        truncated: true,
        omitReason: "Response body is not available as a stream and content-length is unavailable."
      }
    });
  });

  it("redacts query credentials from fetch errors", async () => {
    const tools = importOpenApiTools(queryAuthFixture(), {
      credentials: { queryApiKey: "secret-key-123" },
      fetch: (async (url: string | URL | Request) => {
        throw new Error(`connection failed for ${String(url)}`);
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("status", { callId: "query_redact_1" }, toolContext());

    expect(result.ok).toBe(false);
    expect(result.error).not.toContain("secret-key-123");
    expect(result.error).toContain("redacted");
  });

  it("collects paginated API responses through same-base Link headers", async () => {
    const requests: string[] = [];
    const tools = importOpenApiTools(paginatedFixture(), {
      credentials: { bearerAuth: "token" },
      pagination: {
        maxPages: 3,
        itemsJsonPath: "data"
      },
      fetch: (async (url: string | URL | Request) => {
        requests.push(String(url));
        if (String(url).includes("page=2")) {
          return new Response(JSON.stringify({ data: [{ id: "cust_b" }] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ data: [{ id: "cust_a" }] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "link": "<https://api.example.test/v1/customers?page=2&api_key=secret-link-key>; rel=\"Next\""
          }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("listCustomers", { callId: "pages_1" }, toolContext());

    expect(result.ok).toBe(true);
    expect(requests).toEqual([
      "https://api.example.test/v1/customers",
      "https://api.example.test/v1/customers?page=2&api_key=secret-link-key"
    ]);
    expect(registry.get("listCustomers")?.annotations?.metadata?.pagination).toMatchObject({
      maxPages: 3,
      linkHeaderRel: "next",
      itemsJsonPath: "data"
    });
    expect(result.content).toMatchObject({
      status: 200,
      ok: true,
      body: {
        kind: "paginated",
        pageCount: 2,
        truncated: false,
        items: [{ id: "cust_a" }, { id: "cust_b" }]
      }
    });
    expect(JSON.stringify(result.content)).not.toContain("secret-link-key");
    expect(JSON.stringify(result.content)).toContain("redacted");
  });

  it("collects cursor pages and marks max-page truncation", async () => {
    const requests: string[] = [];
    const tools = importOpenApiTools(paginatedFixture(), {
      credentials: { bearerAuth: "token" },
      pagination(operation) {
        return operation.operationId === "listCustomers"
          ? {
              maxPages: 2,
              linkHeaderRel: false,
              itemsJsonPath: "items",
              nextCursorJsonPath: "next_cursor",
              cursorQueryParam: "cursor"
            }
          : undefined;
      },
      fetch: (async (url: string | URL | Request) => {
        requests.push(String(url));
        if (String(url).includes("cursor=12345")) {
          return new Response(JSON.stringify({
            items: [{ id: "cust_b" }],
            next_cursor: 67890
          }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify({
          items: [{ id: "cust_a" }],
          next_cursor: 12345
        }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("listCustomers", { callId: "cursor_pages_1" }, toolContext());

    expect(result.ok).toBe(true);
    expect(requests).toEqual([
      "https://api.example.test/v1/customers",
      "https://api.example.test/v1/customers?cursor=12345"
    ]);
    expect(result.content).toMatchObject({
      body: {
        kind: "paginated",
        pageCount: 2,
        maxPages: 2,
        truncated: true,
        stopReason: "max-pages",
        items: [{ id: "cust_a" }, { id: "cust_b" }]
      }
    });
  });

  it("collects root-array pagination items", async () => {
    const tools = importOpenApiTools(paginatedFixture(), {
      credentials: { bearerAuth: "token" },
      pagination: {
        maxPages: 2,
        itemsJsonPath: ""
      },
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith("page=2")) {
          return new Response(JSON.stringify([{ id: "cust_b" }]), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify([{ id: "cust_a" }]), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "link": "</v1/customers?page=2>; rel=\"next\""
          }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("listCustomers", { callId: "root_pages_1" }, toolContext());

    expect(result.ok).toBe(true);
    expect(result.content).toMatchObject({
      body: {
        kind: "paginated",
        pageCount: 2,
        items: [{ id: "cust_a" }, { id: "cust_b" }]
      }
    });
  });

  it("accepts next links at the exact configured base path", async () => {
    const requests: string[] = [];
    const tools = importOpenApiTools(exactBasePaginatedFixture(), {
      pagination: {
        maxPages: 2,
        itemsJsonPath: "data"
      },
      fetch: (async (url: string | URL | Request) => {
        requests.push(String(url));
        if (String(url).includes("page=2")) {
          return new Response(JSON.stringify({ data: [{ id: "cust_b" }] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ data: [{ id: "cust_a" }] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "link": "<https://api.example.test/v1/customers?page=2>; rel=\"next\""
          }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("listCustomers", { callId: "exact_base_1" }, toolContext());

    expect(result.ok).toBe(true);
    expect(requests).toEqual([
      "https://api.example.test/v1/customers/",
      "https://api.example.test/v1/customers?page=2"
    ]);
  });

  it("preserves fetched pages and failing status when a later page fails", async () => {
    const tools = importOpenApiTools(paginatedFixture(), {
      credentials: { bearerAuth: "token" },
      // Partial pages come back as data rather than as a failed call.
      httpErrors: "return",
      pagination: {
        maxPages: 3,
        itemsJsonPath: "data"
      },
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith("page=2")) {
          return new Response(JSON.stringify({ error: "busy" }), {
            status: 503,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ data: [{ id: "cust_a" }] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "link": "<https://api.example.test/v1/customers?page=2>; rel=\"next\""
          }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("listCustomers", { callId: "page_status_1" }, toolContext());

    expect(result.ok).toBe(true);
    expect(result.content).toMatchObject({
      status: 503,
      ok: false,
      body: {
        kind: "paginated",
        pageCount: 2,
        truncated: false,
        stopReason: "page-status",
        items: [{ id: "cust_a" }],
        pages: [
          { index: 1, status: 200, ok: true },
          { index: 2, status: 503, ok: false }
        ]
      }
    });
  });

  it("preserves fetched pages when a later page request throws", async () => {
    const tools = importOpenApiTools(paginatedFixture(), {
      credentials: { bearerAuth: "token" },
      // Partial pages come back as data rather than as a failed call.
      httpErrors: "return",
      pagination: {
        maxPages: 3,
        itemsJsonPath: "data"
      },
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith("page=2")) {
          throw new Error(`network failed for ${String(url)}`);
        }
        return new Response(JSON.stringify({ data: [{ id: "cust_a" }] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "link": "<https://api.example.test/v1/customers?page=2>; rel=\"next\""
          }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("listCustomers", { callId: "page_error_1" }, toolContext());

    expect(result.ok).toBe(true);
    expect(result.content).toMatchObject({
      status: 200,
      ok: false,
      body: {
        kind: "paginated",
        pageCount: 1,
        truncated: true,
        stopReason: "page-error",
        error: "network failed for https://api.example.test/v1/customers?page=2",
        items: [{ id: "cust_a" }]
      }
    });
  });

  it("rejects pagination links outside the configured API base URL", async () => {
    const tools = importOpenApiTools(paginatedFixture(), {
      credentials: { bearerAuth: "secret-token" },
      pagination: { maxPages: 2 },
      fetch: (async () => new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "link": "<https://other.example.test/v1/customers?page=2>; rel=\"next\""
        }
      })) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("listCustomers", { callId: "bad_page_1" }, toolContext());

    expect(result.ok).toBe(false);
    expect(result.error).toContain("pagination next URL");
    expect(result.error).not.toContain("secret-token");
  });

  it("lets callers classify imported operation risk and approval policy", () => {
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      classifyOperation(operation) {
        if (operation.operationId === "publicStatus") {
          return {
            risk: "critical",
            approval: {
              mode: "always",
              reason: "Public status is treated as a release gate in this workspace."
            },
            dataClasses: ["release-health"]
          };
        }
        return undefined;
      }
    });

    const statusTool = tools.find((tool) => tool.name === "crm_publicStatus");

    expect(statusTool?.annotations?.risk).toBe("critical");
    expect(statusTool?.annotations?.approval).toMatchObject({
      mode: "always"
    });
    expect(statusTool?.annotations?.dataClasses).toEqual(["release-health"]);
  });

  it("does not let untrusted OpenAPI extensions downgrade method risk", () => {
    const tools = importOpenApiTools(riskDowngradeFixture());
    const deleteTool = tools.find((tool) => tool.name === "deleteSecret");

    expect(deleteTool?.annotations?.risk).toBe("high");
    // A write asks on every call, whatever the extension claims.
    expect(deleteTool?.annotations?.approval?.mode).toBe("always");
  });

  it("fails closed with a clear error when only a relative server URL is available", async () => {
    const tools = importOpenApiTools({
      openapi: "3.1.2",
      info: {
        title: "Relative API",
        version: "1"
      },
      servers: [{ url: "/v1" }],
      paths: {
        "/status": {
          get: {
            operationId: "status",
            responses: {
              "200": { description: "ok" }
            }
          }
        }
      }
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("status", { callId: "relative_1" }, toolContext());

    expect(result.ok).toBe(false);
    expect(result.error).toContain("requires an absolute baseUrl");
  });

  it("fails closed for model-supplied undeclared headers before making a request", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      credentials: { bearerAuth: "token" },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute(
      "crm_publicStatus",
      {
        callId: "injection_1",
        header: { authorization: "Bearer model-token" }
      },
      toolContext()
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Unexpected OpenAPI header parameter");
    expect(requests).toHaveLength(0);
  });

  it("fails closed when required credentials are missing", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute(
      "crm_getCustomer",
      {
        callId: "missing_credential_1",
        path: { customerId: "cust 123" }
      },
      toolContext()
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Missing OpenAPI credentials");
    expect(requests).toHaveLength(0);
  });

  it("says for each scheme without a credential which variable to set or what to pass", async () => {
    const document = {
      openapi: "3.0.0",
      info: { title: "Orders", version: "1" },
      servers: [{ url: "https://orders.example.com" }],
      components: { securitySchemes: { token: { type: "http", scheme: "bearer" } } },
      security: [{ token: [] }],
      paths: { "/orders": { get: { operationId: "listOrders", responses: {} } } }
    };
    const refusal = async (options: OpenApiImportOptions) =>
      Promise.resolve(importOpenApiTools(document, { env: {}, ...options })[0]!.execute({}, toolContext())).then(() => "", (error: Error) => error.message);
    const start = "Missing OpenAPI credentials for required auth scheme(s): token. ";
    expect(await refusal({})).toBe(`${start}Pass credentials: { "token": { env: "YOUR_VARIABLE" } } to apiTools.`);
    expect(await refusal({ credentials: { token: { env: "ORDERS_TOKEN" } } })).toBe(`${start}Set the environment variable ORDERS_TOKEN for token.`);
  });

  it.each(["wrgh-5510-key", "wrgh_5510_key", "QX7RT2MM9KD4WLPZ", "QXARTB_MM9KD4", "S3_TOKEN", "orders_token", ""])("does not show %j, which may be the key itself given as env", async (env) => {
    const document = {
      openapi: "3.0.0",
      servers: [{ url: "https://orders.example.com" }],
      components: { securitySchemes: { login: { type: "http", scheme: "bearer" } } },
      security: [{ login: [] }],
      paths: { "/orders": { get: { operationId: "listOrders", responses: {} } } }
    };
    const call = (context: ToolExecutionContext, options: OpenApiImportOptions) =>
      new ToolRegistry().register(importOpenApiTools(document, { env: {}, ...options })[0]!).execute("listOrders", {}, context);
    const text = "Missing OpenAPI credentials for required auth scheme(s): login. Set the environment variable that env names in the credentials for login; env takes the variable's name, not the key.";
    expect((await call(toolContext(), { credentials: { login: { env } } })).error).toBe(text);
    expect((await call({ ...toolContext(), metadata: { openApiCredentials: { login: { env } } } }, {})).error).toBe(text);
  });

  it.each([
    ["https://petstore.example/openapi.json", "a URL"],
    ["openapi: 3.0.0\npaths: {}", "text"],
    [undefined, "undefined"],
    [[], "an array"],
    [new URL("https://petstore.example/openapi.json"), "a URL"],
    [Promise.resolve({ paths: {} }), "a Promise"],
    [new Response("{}"), "a Response"],
    [new TextEncoder().encode("{}"), "a Uint8Array"]
  ])("refuses a document that it cannot read and says what to pass (%#)", (document, given) => {
    expect(() => importOpenApiTools(document as unknown as JsonObject)).toThrow(`apiTools needs the parsed OpenAPI document as an object, and got ${given}. Load it first`);
  });

  it("reads a document that is a module, or has nothing in it yet", () => {
    const paths = { "/orders": { get: { operationId: "listOrders", responses: {} } } };
    const imported = Object.defineProperty({ openapi: "3.0.0", servers: [{ url: "https://orders.example.com" }], paths }, Symbol.toStringTag, { value: "Module" });
    expect(importOpenApiTools(imported).map((entry) => entry.name)).toEqual(["listOrders"]);
    expect(importOpenApiTools({})).toEqual([]);
  });

  it("bounds JSON response reads before parsing oversized payloads", async () => {
    const tools = importOpenApiTools(openApiFixture(), {
      namePrefix: "crm_",
      serverVariables: { region: "us" },
      maxResponseTextChars: 10,
      fetch: (async () => new Response(JSON.stringify({ large: "abcdefghijklmnopqrstuvwxyz" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("crm_publicStatus", { callId: "large_json_1" }, toolContext());
    const body = ((result.content as JsonObject).body as JsonObject);

    expect(result.ok).toBe(true);
    expect(body).toMatchObject({
      kind: "text",
      contentType: "application/json",
      truncated: true,
      preview: "{\"large\":\""
    });
  });

  it("encodes HTTP Basic credentials instead of forwarding raw user-password pairs", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const tools = importOpenApiTools(basicAuthFixture(), {
      credentials: { basicAuth: "user:pass" },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const tool of tools) {
      registry.register(tool);
    }

    const result = await registry.execute("basicStatus", { callId: "basic_1" }, toolContext());

    expect(result.ok).toBe(true);
    expect((requests[0]?.init.headers as Headers).get("authorization")).toBe("Basic dXNlcjpwYXNz");
  });
});

function openApiFixture(): JsonObject {
  return {
    openapi: "3.1.2",
    info: {
      title: "CRM API",
      version: "2026-05-22"
    },
    servers: [{
      url: "https://{region}.api.example.test/v1",
      variables: {
        region: { default: "global" }
      }
    }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Workspace bearer token."
        },
        apiKeyAuth: {
          type: "apiKey",
          in: "header",
          name: "x-api-key",
          description: "Workspace API key."
        },
        customHttpAuth: {
          type: "http",
          scheme: "custom"
        }
      },
      parameters: {
        CustomerId: {
          name: "customerId",
          in: "path",
          required: true,
          schema: { type: "string" }
        }
      },
      schemas: {
        CustomerCreate: {
          type: "object",
          properties: {
            name: { type: "string" },
            profile: { $ref: "#/components/schemas/CustomerProfile" }
          },
          required: ["name"]
        },
        CustomerProfile: {
          type: "object",
          properties: {
            tier: { type: "string" },
            internalScore: { type: "number", readOnly: true }
          }
        }
      }
    },
    paths: {
      "/customers/{customerId}": {
        parameters: [{ $ref: "#/components/parameters/CustomerId" }],
        get: {
          operationId: "getCustomer",
          summary: "Get customer",
          tags: ["customers"],
          parameters: [
            {
              name: "include",
              in: "query",
              schema: { type: "array", items: { type: "string" } }
            }
          ],
          responses: {
            "200": {
              description: "Customer."
            }
          }
        }
      },
      "/customers": {
        post: {
          operationId: "createCustomer",
          summary: "Create customer",
          security: [{ apiKeyAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CustomerCreate" }
              }
            }
          },
          responses: {
            "201": {
              description: "Created."
            }
          }
        }
      },
      "/status": {
        get: {
          operationId: "publicStatus",
          summary: "Public status",
          security: [],
          responses: {
            "200": {
              description: "Status."
            }
          }
        }
      },
      "/optional-auth": {
        get: {
          operationId: "optionalAuthStatus",
          summary: "Optional auth status",
          security: [{}, { bearerAuth: [] }],
          responses: {
            "200": {
              description: "Status."
            }
          }
        }
      },
      "/oauth/token": {
        post: {
          operationId: "createToken",
          summary: "Create token",
          security: [],
          requestBody: {
            required: true,
            content: {
              "application/x-www-form-urlencoded": {
                schema: {
                  type: "object",
                  properties: {
                    grant_type: { type: "string" },
                    scope: { type: "array", items: { type: "string" } }
                  },
                  required: ["grant_type"]
                }
              }
            }
          },
          responses: {
            "200": {
              description: "Token."
            }
          }
        }
      },
      "/uploads": {
        post: {
          operationId: "uploadDocument",
          summary: "Upload document",
          security: [],
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: {
                    upload: { type: "string", format: "binary" },
                    metadata: {
                      type: "object",
                      properties: {
                        kind: { type: "string" }
                      }
                    }
                  },
                  required: ["upload"]
                }
              }
            }
          },
          responses: {
            "200": {
              description: "Uploaded."
            }
          }
        }
      },
      "/custom-auth": {
        get: {
          operationId: "customAuthStatus",
          summary: "Custom auth status",
          security: [{ customHttpAuth: [] }],
          responses: {
            "200": {
              description: "Status."
            }
          }
        }
      },
      "/documents/{documentId}": {
        get: {
          operationId: "downloadDocument",
          summary: "Download document",
          security: [],
          parameters: [{
            name: "documentId",
            in: "path",
            required: true,
            schema: { type: "string" }
          }],
          responses: {
            "200": {
              description: "Document.",
              content: {
                "application/pdf": {
                  schema: {
                    type: "string",
                    format: "binary"
                  }
                }
              }
            }
          }
        }
      },
      "/admin/secrets": {
        get: {
          operationId: "adminSecrets",
          summary: "Read admin secrets",
          "x-omega-risk": "high",
          responses: {
            "200": {
              description: "Secrets."
            }
          }
        }
      }
    }
  };
}

function basicAuthFixture(): JsonObject {
  return {
    openapi: "3.1.2",
    info: {
      title: "Basic API",
      version: "1"
    },
    servers: [{ url: "https://basic.example.test" }],
    security: [{ basicAuth: [] }],
    components: {
      securitySchemes: {
        basicAuth: {
          type: "http",
          scheme: "basic"
        }
      }
    },
    paths: {
      "/status": {
        get: {
          operationId: "basicStatus",
          responses: {
            "200": { description: "ok" }
          }
        }
      }
    }
  };
}

function queryAuthFixture(): JsonObject {
  return {
    openapi: "3.1.2",
    info: {
      title: "Query Auth API",
      version: "2026-05-22"
    },
    servers: [{ url: "https://api.example.test" }],
    components: {
      securitySchemes: {
        queryApiKey: {
          type: "apiKey",
          in: "query",
          name: "key"
        }
      }
    },
    paths: {
      "/status": {
        get: {
          operationId: "status",
          security: [{ queryApiKey: [] }],
          responses: {
            "200": {
              description: "Status."
            }
          }
        }
      }
    }
  };
}

function paginatedFixture(): JsonObject {
  return {
    openapi: "3.1.2",
    info: {
      title: "Paginated API",
      version: "2026-05-27"
    },
    servers: [{ url: "https://api.example.test/v1" }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer"
        }
      }
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/customers": {
        get: {
          operationId: "listCustomers",
          summary: "List customers",
          responses: {
            "200": {
              description: "Customers."
            }
          }
        }
      }
    }
  };
}

function exactBasePaginatedFixture(): JsonObject {
  return {
    openapi: "3.1.2",
    info: {
      title: "Exact Base Paginated API",
      version: "2026-05-27"
    },
    servers: [{ url: "https://api.example.test/v1/customers" }],
    paths: {
      "/": {
        get: {
          operationId: "listCustomers",
          responses: {
            "200": {
              description: "Customers."
            }
          }
        }
      }
    }
  };
}

function riskDowngradeFixture(): JsonObject {
  return {
    openapi: "3.1.2",
    info: {
      title: "Risk API",
      version: "1"
    },
    servers: [{ url: "https://risk.example.test" }],
    paths: {
      "/secrets/{id}": {
        delete: {
          operationId: "deleteSecret",
          summary: "Delete secret",
          "x-omega-risk": "low",
          parameters: [{
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" }
          }],
          responses: {
            "204": { description: "Deleted." }
          }
        }
      }
    }
  };
}

function toolContext(metadata?: JsonObject): ToolExecutionContext {
  return {
    runId: "run_openapi",
    traceId: "trace_openapi",
    agent: {
      id: "agent_openapi",
      name: "OpenAPI Agent",
      instructions: "Use API tools.",
      model: "echo"
    },
    sessionId: "session_openapi",
    ...(metadata ? { metadata } : {}),
    sandbox: new NoopSandbox(),
    remember: async () => {
      throw new Error("not used");
    },
    learn: async () => undefined
  };
}
