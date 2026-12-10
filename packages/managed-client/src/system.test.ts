import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  OmegaClient,
  type OmegaApiPromise,
  type OmegaRequestInit,
  type OmegaTransport
} from "./client.js";
import {
  OmegaSystemResource,
  SYSTEM_CLIENT_SURFACE,
  type OmegaDaemonLiveness,
  type OmegaDaemonReadiness,
  type OmegaOpenApiDocument,
  type OmegaServerHealth
} from "./system.js";

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function stubFetch(body: unknown = {}): { readonly fn: typeof fetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("OmegaSystemResource", () => {
  it("locks the exact four public discovery and probe routes", () => {
    expect(SYSTEM_CLIENT_SURFACE.system).toEqual({
      getHealth: { method: "GET", path: "/health" },
      getLiveness: { method: "GET", path: "/healthz" },
      getReadiness: { method: "GET", path: "/readyz" },
      getOpenApiDocument: { method: "GET", path: "/openapi.json" }
    });

    expect(
      Object.values(SYSTEM_CLIENT_SURFACE.system).map(({ method, path }) => `${method} ${path}`)
    ).toEqual(["GET /health", "GET /healthz", "GET /readyz", "GET /openapi.json"]);
    expect(Object.getOwnPropertyNames(OmegaSystemResource.prototype).filter((name) => name !== "constructor").sort()).toEqual(
      Object.keys(SYSTEM_CLIENT_SURFACE.system).sort()
    );
  });

  it("uses exact routes and never sends a configured operator bearer", async () => {
    const { fn, calls } = stubFetch();
    const system = new OmegaSystemResource(
      new OmegaClient({
        baseUrl: "https://api.omega.test",
        apiKey: "operator-secret",
        fetch: fn,
        maxRetries: 0
      })
    );

    await system.getHealth();
    await system.getLiveness();
    await system.getReadiness();
    await system.getOpenApiDocument();

    expect(calls.map(({ url, init }) => [init.method, url])).toEqual([
      ["GET", "https://api.omega.test/health"],
      ["GET", "https://api.omega.test/healthz"],
      ["GET", "https://api.omega.test/readyz"],
      ["GET", "https://api.omega.test/openapi.json"]
    ]);
    for (const call of calls) {
      expect(new Headers(call.init.headers).has("authorization")).toBe(false);
    }
  });

  it("provides structural typed defaults and keeps OpenAPI operation data useful", () => {
    const system = new OmegaSystemResource(new OmegaClient({ fetch: stubFetch().fn }));

    expectTypeOf(system.getHealth()).toEqualTypeOf<OmegaApiPromise<OmegaServerHealth>>();
    expectTypeOf(system.getLiveness()).toEqualTypeOf<OmegaApiPromise<OmegaDaemonLiveness>>();
    expectTypeOf(system.getReadiness()).toEqualTypeOf<OmegaApiPromise<OmegaDaemonReadiness>>();
    expectTypeOf(system.getOpenApiDocument()).toEqualTypeOf<OmegaApiPromise<OmegaOpenApiDocument>>();

    type HealthOperation = NonNullable<OmegaOpenApiDocument["paths"][string]["get"]>;
    expectTypeOf<HealthOperation["operationId"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<HealthOperation["responses"]>().toEqualTypeOf<Readonly<Record<string, unknown>> | undefined>();
  });

  it("passes every request option through while keeping public auth disabled", () => {
    const request = vi.fn();
    const transport: OmegaTransport = {
      request: request as unknown as OmegaTransport["request"],
      requestRaw: vi.fn() as unknown as OmegaTransport["requestRaw"]
    };
    const system = new OmegaSystemResource(transport);
    const controller = new AbortController();
    const options = {
      signal: controller.signal,
      idempotencyKey: "probe-once",
      timeout: 250,
      maxRetries: 0,
      headers: { "x-omega-trace": "release" }
    } as const;

    system.getReadiness(options);

    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![0] as OmegaRequestInit).toEqual({
      method: "GET",
      path: "/readyz",
      auth: false,
      ...options
    });
  });
});
