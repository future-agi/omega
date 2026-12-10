// The root `GET /openapi.json` of the LangGraph-wire routes, on a real startAgentServer.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STUDIO_COMPONENT_SCHEMAS, studioOpenApiDocument, validateStudioJsonSchema } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { LANGGRAPH_ROUTES } from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-openapi-token-000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const ENTRIES = [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }, { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }];

async function serve(extra: { auth?: string; http?: unknown } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-openapi-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (extra.auth !== undefined || extra.http !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
      entries: ENTRIES, ...(extra.auth === undefined ? {} : { auth: { path: "./auth.mjs:auth" } }), ...(extra.http === undefined ? {} : { http: extra.http })
    }));
    if (extra.auth !== undefined) await writeFile(path.join(dir, "auth.mjs"), extra.auth);
    if (extra.http !== undefined) await writeFile(path.join(dir, "routes.mjs"), "export const handler = () => new Response('ok');\n");
  }
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, { method, headers, signal: AbortSignal.timeout(20_000) });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: response.headers, text, json };
  };
  return { server, call };
}

describe("GET /openapi.json (LangGraph-compatible document)", () => {
  it("is open, 3.1, valid, lists every LANGGRAPH_ROUTES method and pattern, and never says omega dev", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const answer = await call("GET", "/openapi.json");
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toContain("application/json");
    const document = answer.json;
    expect(document.openapi).toBe("3.1.0");
    expect(validateStudioJsonSchema(STUDIO_COMPONENT_SCHEMAS.OpenApiDocument!, document, { components: { schemas: STUDIO_COMPONENT_SCHEMAS } } as never)).toEqual([]);
    for (const route of LANGGRAPH_ROUTES) {
      const operation = document.paths?.[route.pattern]?.[route.method.toLowerCase()];
      expect(operation, `${route.method} ${route.pattern}`).toBeDefined();
      // A cron delete answers 200 `{}`; a store put answers 204.
      const noContent = route.pattern.endsWith("/cancel") || (route.method === "DELETE" && route.pattern !== "/runs/crons/{cron_id}") || (route.method === "PUT" && route.pattern === "/store/items");
      expect(operation["x-omega-studio-operation"], "no internal Studio operation name").toBeUndefined();
      expect(Object.keys(operation.responses)).toEqual(expect.arrayContaining([noContent ? "204" : "200", "401", "404"]));
    }
    expect(Object.keys(document.components.securitySchemes).sort()).toEqual(["apiKey", "bearer"]);
    expect(answer.text).not.toContain("omega dev");
    expect(document.paths["/ok"].get.responses["200"].content["application/json"].example).toEqual({ ok: true });
    expect(JSON.stringify(document)).not.toContain("x-omega-custom-mounts");
    expect(Object.values<any>(document.paths).flatMap(item => Object.values<any>(item)).some(operation => operation.tags?.includes("custom"))).toBe(false);
  });

  it("is admitted like GET /studio/v1/openapi.json: no token, and no project auth handler refuses or is asked", { timeout: 60_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: () => undefined,
        auth: { 'docs:read': () => ({ allow: false, status: 403 }), 'threads:read': () => ({ allow: false, status: 403 }), '*': () => ({ allow: false, status: 403 }) }
      };
    ` });
    const studio = await call("GET", "/studio/v1/openapi.json");
    const root = await call("GET", "/openapi.json");
    expect(studio.status).toBe(200);
    expect(root.status).toBe(studio.status);
    expect((await call("HEAD", "/openapi.json")).status).toBe(200);
    expect((await call("POST", "/threads/search", { "x-api-key": TOKEN })).status).toBeGreaterThanOrEqual(400);
  });

  it("lists only the LangGraph-wire routes: no custom route, no mount prefix, no deployment name or revision, no server version", { timeout: 60_000 }, async () => {
    const authorize = { method: "GET", path: "/studio/v1/info" };
    const { call } = await serve({ http: {
      routes: [{ method: "POST", path: "/custom/internal/billing-webhook", module: "./routes.mjs", export: "handler", authorize }],
      mounts: [{ prefix: "/admin-tools/", module: "./routes.mjs", export: "handler", authorize }]
    } });
    const answer = await call("GET", "/openapi.json");
    expect(answer.status).toBe(200);
    expect(answer.text).not.toContain("billing-webhook");
    expect(answer.text).not.toContain("admin-tools");
    expect(answer.text).not.toContain("x-omega-custom-mounts");
    expect(answer.text).not.toContain("custom");
    const health = (await call("GET", "/health")).json;
    for (const secret of [health?.deployment?.name, health?.deployment?.revision].filter((value): value is string => typeof value === "string" && value !== "")) {
      expect(answer.text, `the deployment stamp ${secret} is not in the open document`).not.toContain(secret);
    }
    expect(answer.json.info.version).not.toMatch(/\d+\.\d+\.\d+|omega-langgraph-wire/);
    // The whole served text, not only info.version: no example is sourced from the deployment's runtime constants.
    expect(answer.text).not.toMatch(/omega-langgraph-wire/);
    expect(answer.text).not.toMatch(/thread_ttl|langsmith|"flags"/);
    const examples: unknown[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node !== null && typeof node === "object") for (const [key, value] of Object.entries(node)) { if (key === "example") examples.push(value); else walk(value); }
    };
    walk(answer.json);
    expect(examples).toEqual([{ ok: true }]);
    expect(Object.keys(answer.json.paths).sort()).toEqual([...new Set(LANGGRAPH_ROUTES.map(route => route.pattern))].sort());
    expect((await call("GET", "/custom/internal/billing-webhook", { authorization: `Bearer ${TOKEN}` })).status).toBeLessThan(500);
  });

  it("declares the answers the mount gives: arrays for the four lists, 204 with no body for delete and cancel, {detail} for every refusal", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const document = (await call("GET", "/openapi.json")).json;
    for (const [pattern, method] of [["/assistants/search", "post"], ["/threads/search", "post"], ["/threads/{thread_id}/history", "post"], ["/threads/{thread_id}/runs", "get"]] as const) {
      const schema = document.paths[pattern][method].responses["200"].content["application/json"].schema;
      expect(schema, `${method} ${pattern}`).toMatchObject({ type: "array", items: { type: "object" } });
    }
    for (const [pattern, method] of [["/threads/{thread_id}", "delete"], ["/threads/{thread_id}/runs/{run_id}/cancel", "post"], ["/runs/cancel", "post"]] as const) {
      const responses = document.paths[pattern][method].responses;
      expect(responses["204"], `${method} ${pattern}`).toBeDefined();
      expect(responses["204"].content).toBeUndefined();
      expect(responses["200"]).toBeUndefined();
    }
    for (const route of LANGGRAPH_ROUTES) {
      const responses = document.paths[route.pattern][route.method.toLowerCase()].responses;
      for (const status of ["400", "401", "403", "404", "409", "413", "422", "429", "502", "503"]) expect(responses[status], `${route.method} ${route.pattern} ${status}`).toBeDefined();
    }
  });

  it("agrees with the live answers: each declared top-level shape is what the mount sends", { timeout: 60_000 }, async () => {
    const { server } = await serve();
    const document = (await (await fetch(server.url + "/openapi.json")).json()) as any;
    const headers = { "x-api-key": TOKEN, "content-type": "application/json" };
    const send = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(server.url + route, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000) });
      const text = await response.text();
      return { status: response.status, value: text === "" ? undefined : JSON.parse(text) };
    };
    const declared = (pattern: string, method: string) => Object.keys(document.paths[pattern][method].responses).includes("204") ? "none"
      : document.paths[pattern][method].responses["200"].content["application/json"].schema.type;
    const thread = await send("POST", "/threads", {});
    expect(thread.status).toBe(200);
    expect(declared("/threads", "post")).toBe("object");
    const id = thread.value.thread_id as string;
    const shape = (value: unknown) => value === undefined ? "none" : Array.isArray(value) ? "array" : "object";
    const checks: Array<[string, string, string, unknown?]> = [
      ["/assistants/search", "post", "/assistants/search", {}], ["/threads/search", "post", "/threads/search", {}],
      ["/threads/{thread_id}/history", "post", `/threads/${id}/history`, {}], ["/threads/{thread_id}/runs", "get", `/threads/${id}/runs`]
    ];
    for (const [pattern, method, route, body] of checks) {
      const answer = await send(method.toUpperCase(), route, body);
      expect(answer.status, `${method} ${pattern}`).toBe(200);
      expect(shape(answer.value), `${method} ${pattern}`).toBe(declared(pattern, method));
    }
    const removed = await send("DELETE", `/threads/${id}`);
    expect(removed.status).toBe(204);
    expect(declared("/threads/{thread_id}", "delete")).toBe("none");
  });

  it("gives every operation a unique operationId and declares every templated path parameter", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const document = (await call("GET", "/openapi.json")).json;
    const ids: string[] = [];
    for (const [pattern, item] of Object.entries<any>(document.paths)) {
      const names = [...pattern.matchAll(/\{([^}]+)\}/g)].map(match => match[1]);
      for (const operation of Object.values<any>(item)) {
        ids.push(operation.operationId);
        expect((operation.parameters ?? []).filter((parameter: any) => parameter.in === "path").map((parameter: any) => parameter.name).sort(), pattern).toEqual([...names].sort());
      }
    }
    expect(ids.length).toBeGreaterThan(10);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("refuses a project that declares /openapi.json as a custom route or mount, which would shadow the document", { timeout: 60_000 }, async () => {
    const authorize = { method: "GET", path: "/studio/v1/info" };
    await expect(serve({ http: { routes: [{ method: "GET", path: "/openapi.json", module: "./routes.mjs", export: "handler", authorize }] } })).rejects.toThrow();
    await expect(serve({ http: { mounts: [{ prefix: "/openapi.json/", module: "./routes.mjs", export: "handler", authorize }] } })).rejects.toThrow();
  });

  it("refuses other methods with LangGraph's fixed {detail}, leaves the Studio document unchanged, and keeps /docs linked", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const post = await call("POST", "/openapi.json", { "x-api-key": TOKEN });
    expect(post.status).toBe(404);
    expect(post.json).toEqual({ detail: expect.any(String) });
    const studio = await call("GET", "/studio/v1/openapi.json");
    expect(studio.json).toEqual(JSON.parse(JSON.stringify(studioOpenApiDocument({ mode: "serve", deployment: null, authHandlers: false }))));
    expect(studio.json.paths["/openapi.json"]).toBeUndefined();
    const docs = await call("GET", "/docs");
    expect(docs.text).toContain('LangGraph-compatible API: <a href="/openapi.json">/openapi.json</a>');
  });
});
