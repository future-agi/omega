import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  OmegaApiError,
  OmegaClient,
  OmegaResponseValidationError,
  type OmegaApiPromise,
  type OmegaRequestInit,
  type OmegaTransport
} from "./client.js";
import {
  FILES_CLIENT_SURFACE,
  OmegaFilesResource,
  type OmegaFileContentResult,
  type OmegaFilesListing
} from "./files.js";

const HASH = "a".repeat(64);
const ID = `sha256-${HASH}`;
const AT = "2026-07-14T12:00:00.000Z";

function listing(extra: Record<string, unknown> = {}): OmegaFilesListing {
  return {
    schemaVersion: "omega-files/v1",
    scope: "task",
    ref: "task:one",
    generatedAt: AT,
    files: [{
      id: ID,
      path: "reports/result.txt",
      mediaType: "text/plain",
      size: 3,
      sha256: HASH,
      artifactRef: { id: ID, sha256: HASH, mediaType: "text/plain", size: 3 }
    }],
    ...extra
  };
}

describe("files SDK", () => {
  it("locks the exact route surface and typed method defaults", () => {
    expect(FILES_CLIENT_SURFACE.files).toEqual({
      list: { method: "GET", path: "/files" },
      content: { method: "GET", path: "/files/:id/content" }
    });
    expect(Object.getOwnPropertyNames(OmegaFilesResource.prototype).filter((name) => name !== "constructor").sort())
      .toEqual(["content", "list"]);

    const transport = {
      request: vi.fn(() => Promise.resolve(listing())) as unknown as OmegaTransport["request"],
      requestRaw: vi.fn(() => Promise.resolve(
        new Response(null, { status: 304, headers: { etag: `"${HASH}"` } })
      ))
    } satisfies OmegaTransport;
    const files = new OmegaFilesResource(transport);
    expectTypeOf(files.list({ scope: "task" })).toEqualTypeOf<OmegaApiPromise<OmegaFilesListing>>();
    expectTypeOf(files.content(ID)).toEqualTypeOf<Promise<OmegaFileContentResult>>();
  });

  it("lists with exact query parameters, bearer auth, request options, and response validation", async () => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify(listing()), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof globalThis.fetch;
    const client = new OmegaClient({
      baseUrl: "https://api.omega.test/",
      bearer: "session-token",
      fetch,
      maxRetries: 0
    });
    const controller = new AbortController();

    await expect(client.files.list(
      { scope: "task", ref: "task:one" },
      { signal: controller.signal, timeout: 500, maxRetries: 0, headers: { "x-trace": "files" } }
    )).resolves.toEqual(listing());

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.omega.test/files?scope=task&ref=task%3Aone");
    expect(calls[0]!.init.method).toBe("GET");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("authorization")).toBe("Bearer session-token");
    expect(headers.get("x-trace")).toBe("files");
    expect(calls[0]!.init.signal).toBeDefined();
  });

  it("rejects listing fields outside the exact omega-files/v1 contract", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(listing({ request_id: "req_extra" })), {
      status: 200,
      headers: { "content-type": "application/json" }
    })) as unknown as typeof globalThis.fetch;
    const client = new OmegaClient({ fetch, maxRetries: 0 });

    await expect(client.files.list({ scope: "task", ref: "task:one" }))
      .rejects.toBeInstanceOf(OmegaResponseValidationError);
  });

  it("buffers a verified 200 response and returns a typed 304 without claiming a stream", async () => {
    const calls: RequestInit[] = [];
    const responses = [
      new Response(new Uint8Array([111, 110, 101]), {
        status: 200,
        headers: {
          "content-type": "text/plain",
          "content-length": "3",
          "content-disposition": "attachment; filename=\"result.txt\"",
          etag: `"${HASH}"`
        }
      }),
      new Response(null, { status: 304, headers: { etag: `"${HASH}"` } })
    ];
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return responses.shift()!;
    }) as unknown as typeof globalThis.fetch;
    const client = new OmegaClient({ bearer: "session-token", fetch, maxRetries: 0 });

    await expect(client.files.content(ID)).resolves.toEqual({
      status: 200,
      id: ID,
      bytes: new Uint8Array([111, 110, 101]),
      mediaType: "text/plain",
      size: 3,
      contentDisposition: "attachment; filename=\"result.txt\"",
      etag: `"${HASH}"`
    });
    await expect(client.files.content(ID, {
      ifNoneMatch: `"${HASH}"`,
      headers: { "x-trace": "conditional" }
    })).resolves.toEqual({ status: 304, id: ID, etag: `"${HASH}"` });

    expect(new Headers(calls[1]!.headers).get("if-none-match")).toBe(`"${HASH}"`);
    expect(new Headers(calls[1]!.headers).get("x-trace")).toBe("conditional");
    expect(new Headers(calls[1]!.headers).get("authorization")).toBe("Bearer session-token");
  });

  it("uses existing SDK errors for endpoint failures and malformed or oversized content", async () => {
    const responses = [
      new Response(JSON.stringify({
        schemaVersion: "omega-files/v1",
        error: { code: "not_found", message: "File resource not found." }
      }), { status: 404, headers: { "content-type": "application/json" } }),
      new Response(new Uint8Array([1]), {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(64 * 1024 * 1024 + 1),
          etag: `"${HASH}"`
        }
      })
    ];
    const fetch = vi.fn(async () => responses.shift()!) as unknown as typeof globalThis.fetch;
    const client = new OmegaClient({ fetch, maxRetries: 0 });

    const notFound = await client.files.content(ID).catch((error: unknown) => error);
    expect(notFound).toBeInstanceOf(OmegaApiError);
    expect(notFound).toMatchObject({ status: 404, message: "File resource not found." });
    await expect(client.files.content(ID)).rejects.toBeInstanceOf(OmegaResponseValidationError);

    await expect(client.files.content("sha256-ABC")).rejects.toBeInstanceOf(TypeError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("forwards exact list/content request shapes through a resource transport", async () => {
    const calls: OmegaRequestInit[] = [];
    const transport: OmegaTransport = {
      request<T>(init: OmegaRequestInit): OmegaApiPromise<T> {
        calls.push(init);
        return Promise.resolve(listing()) as unknown as OmegaApiPromise<T>;
      },
      requestRaw(init: OmegaRequestInit): Promise<Response> {
        calls.push(init);
        return Promise.resolve(new Response(null, { status: 304, headers: { etag: `"${HASH}"` } }));
      }
    };
    const files = new OmegaFilesResource(transport);

    await files.list({ scope: "agent", ref: "agent:one" }, { timeout: 250 });
    await files.content(ID, { ifNoneMatch: "*", maxRetries: 0 });

    expect(calls[0]).toMatchObject({
      method: "GET",
      path: "/files",
      query: { scope: "agent", ref: "agent:one" },
      timeout: 250,
      validateResponse: expect.any(Function)
    });
    expect(calls[1]).toEqual({
      method: "GET",
      path: `/files/${ID}/content`,
      maxRetries: 0,
      headers: { "If-None-Match": "*" }
    });
  });
});
