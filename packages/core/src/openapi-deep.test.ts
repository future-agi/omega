import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { NoopSandbox, ToolRegistry, importOpenApiTools, type JsonObject, type ToolExecutionContext } from "./index.js";

/** OpenAPI import against a real local HTTP server: URL building, validation, name handling, error paths. */

interface Seen { method: string; url: string; headers: IncomingMessage["headers"]; body: string }
const seen: Seen[] = [];
let http: Server | undefined;
afterEach(async () => {
  seen.length = 0;
  await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
  http = undefined;
});

async function api(status = 200): Promise<string> {
  http = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ ok: status < 400 }));
    });
  });
  await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(http!.address() as AddressInfo).port}`;
}

const spec = (): JsonObject => ({
  openapi: "3.0.3",
  info: { title: "Pets", version: "1" },
  paths: {
    "/pets/{petId}": {
      parameters: [{ name: "petId", in: "path", required: true, schema: { type: "string" } }],
      get: {
        operationId: "getPet",
        parameters: [
          { name: "tags", in: "query", schema: { type: "array", items: { type: "string" } } },
          { name: "limit", in: "query", schema: { type: "integer" } }
        ]
      },
      delete: { operationId: "deletePet" }
    },
    "/pets": {
      get: { operationId: "listPets", tags: ["read"] },
      post: { operationId: "addPet", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name"], properties: { name: { type: "string" } } } } } } }
    }
  }
});

const context: ToolExecutionContext = {
  runId: "r", traceId: "t", sessionId: "s", agent: { id: "a", name: "a", instructions: "", model: "none" },
  sandbox: new NoopSandbox(), remember: async (r) => r as never, learn: async () => undefined
};
async function run(registry: ToolRegistry, name: string, args: JsonObject) {
  return registry.execute(name, { ...args, callId: "c1" }, context);
}
function registryFor(tools: ReturnType<typeof importOpenApiTools>): ToolRegistry {
  const registry = new ToolRegistry({ validateInput: true });
  tools.forEach((tool) => registry.register(tool));
  return registry;
}

describe("importOpenApiTools against a live local API", () => {
  it("percent-encodes path parameters so a value cannot add segments, a query, or traverse", async () => {
    const baseUrl = await api();
    const registry = registryFor(importOpenApiTools(spec(), { baseUrl }));
    for (const petId of ["a/b", "../admin", "x?y=1", "x#frag", "ünï cøde", "%2e%2e"]) {
      const result = await run(registry, "getPet", { path: { petId } });
      expect(result.ok, `${petId} ${JSON.stringify(result)}`).toBe(true);
      const path = seen.at(-1)!.url;
      expect(path.startsWith("/pets/")).toBe(true);
      const segment = path.slice("/pets/".length);
      expect(segment, petId).not.toMatch(/[/?#]/);
      expect([".", ".."], petId).not.toContain(segment); // a dot segment would be normalised away from /pets/
      expect(decodeURIComponent(segment)).toBe(petId);
    }
  });

  it("refuses a '.' or '..' path value, which the URL parser would resolve out of the operation's path", async () => {
    const baseUrl = await api();
    const registry = registryFor(importOpenApiTools(spec(), { baseUrl }));
    for (const petId of [".", ".."]) {
      const result = await run(registry, "getPet", { path: { petId } });
      expect(result.ok, petId).toBe(false);
      expect(result.error).toMatch(/dot segment/);
    }
    expect(seen).toHaveLength(0);
  });

  it("sends query parameters, repeating an array, and omits an unset one", async () => {
    const baseUrl = await api();
    const registry = registryFor(importOpenApiTools(spec(), { baseUrl }));
    await run(registry, "getPet", { path: { petId: "7" }, query: { tags: ["a", "b c"], limit: 5 } });
    const query = new URL(seen.at(-1)!.url, "http://x").searchParams;
    expect(query.getAll("tags")).toEqual(["a", "b c"]);
    expect(query.get("limit")).toBe("5");
    await run(registry, "getPet", { path: { petId: "7" } });
    expect(seen.at(-1)!.url).toBe("/pets/7");
  });

  it("rejects a call without its required path parameter before any request leaves", async () => {
    const baseUrl = await api();
    const registry = registryFor(importOpenApiTools(spec(), { baseUrl }));
    const result = await run(registry, "getPet", {});
    expect(result.ok).toBe(false);
    expect(seen).toHaveLength(0);
  });

  it("sends a JSON body with its content type, and refuses a body missing a required field", async () => {
    const baseUrl = await api();
    const registry = registryFor(importOpenApiTools(spec(), { baseUrl }));
    expect((await run(registry, "addPet", { body: { name: "Rex" } })).ok).toBe(true);
    expect(seen.at(-1)).toMatchObject({ method: "POST", body: JSON.stringify({ name: "Rex" }) });
    expect(String(seen.at(-1)!.headers["content-type"])).toContain("application/json");
    const before = seen.length;
    expect((await run(registry, "addPet", { body: {} })).ok).toBe(false);
    expect(seen).toHaveLength(before);
  });

  it("fails a 4xx/5xx call with the status by default, and returns it as data with httpErrors: return", async () => {
    for (const status of [404, 500]) {
      const baseUrl = await api(status);
      const failing = await run(registryFor(importOpenApiTools(spec(), { baseUrl })), "listPets", {});
      expect(failing.ok).toBe(false);
      expect(JSON.stringify(failing)).toContain(String(status));
      const data = await run(registryFor(importOpenApiTools(spec(), { baseUrl, httpErrors: "return" })), "listPets", {});
      expect(data.ok).toBe(true);
      await new Promise<void>((resolve) => http!.close(() => resolve()));
      http = undefined;
    }
  });

  it("reports a refused connection as a failed call, not a crash or a hang", async () => {
    const baseUrl = await api();
    await new Promise<void>((resolve) => http!.close(() => resolve()));
    http = undefined;
    const result = await run(registryFor(importOpenApiTools(spec(), { baseUrl, timeoutMs: 2_000 })), "listPets", {});
    expect(result.ok).toBe(false);
  });

  it("filters operations with includeOperation, and prefixes and normalizes names", () => {
    const only = importOpenApiTools(spec(), { baseUrl: "http://x", includeOperation: (op) => op.method === "GET" });
    expect(only.map((tool) => tool.name).sort()).toEqual(["getPet", "listPets"]);
    const names = importOpenApiTools(spec(), { baseUrl: "http://x", namePrefix: "pets_" }).map((tool) => tool.name);
    expect(names.every((name) => name.startsWith("pets_") && /^[A-Za-z0-9_-]{1,64}$/.test(name))).toBe(true);
  });

  it("gives an operation with no operationId a name that cannot collide with another", () => {
    const document: JsonObject = { openapi: "3.0.0", info: { title: "t", version: "1" }, paths: { "/a/{x}": { get: {}, put: {} }, "/a-x": { get: {} } } };
    const names = importOpenApiTools(document, { baseUrl: "http://x" }).map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(3);
  });

  it("imports nothing from a document with no paths, or with malformed path entries", () => {
    expect(importOpenApiTools({ openapi: "3.0.0" } as JsonObject, { baseUrl: "http://x" })).toEqual([]);
    expect(importOpenApiTools({ openapi: "3.0.0", paths: { "/a": null, "/b": "x", "/c": { get: "nope" } } } as unknown as JsonObject, { baseUrl: "http://x" })).toEqual([]);
  });

  it("fails a call whose header value carries CR/LF, and nothing reaches the wire", async () => {
    const baseUrl = await api();
    const document = spec();
    (document.paths as JsonObject)["/h"] = { get: { operationId: "withHeader", parameters: [{ name: "x-trace", in: "header", schema: { type: "string" } }] } };
    const registry = registryFor(importOpenApiTools(document, { baseUrl }));
    const result = await run(registry, "withHeader", { header: { "x-trace": "a\r\nx-injected: 1" } });
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/invalid header value/i);
    expect(seen).toHaveLength(0);
  });

  it("refuses spec header parameters the model must not set (Authorization, Host, any case), and sends nothing", async () => {
    const baseUrl = await api();
    for (const name of ["Authorization", "Host", "X-API-KEY", "Cookie"]) {
      const document = spec();
      (document.paths as JsonObject)["/h"] = { get: { operationId: "withHeader", parameters: [{ name, in: "header", schema: { type: "string" } }] } };
      const registry = registryFor(importOpenApiTools(document, { baseUrl }));
      const result = await run(registry, "withHeader", { header: { [name]: "Bearer forged" } });
      expect(result.ok, name).toBe(false);
      expect(String(result.error), name).toMatch(/reserved for runtime control/);
    }
    expect(seen).toHaveLength(0);
  });

});
