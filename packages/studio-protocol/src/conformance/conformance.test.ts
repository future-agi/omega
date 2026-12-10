import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { studioGeneratedArtifacts } from "./cli.js";
import { STUDIO_COMPONENT_SCHEMAS, STUDIO_PROJECT_MANIFEST_SCHEMA } from "./components.js";
import { StudioSchemaError, validateStudioJsonSchema } from "./json-schema.js";
import { isPublicStudioOperation, STUDIO_OPERATIONS, studioOpenApiDocument } from "./openapi.js";
import { checkResponse, findOperation } from "./shape-suite.js";

const document = studioOpenApiDocument();
const component = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const validEntry = {
  id: "router", kind: "workflow", label: "Router", source: { module: "./entries/router.ts", export: "workflow" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: `sha256:${"a".repeat(64)}`
};

describe("Studio protocol JSON Schemas", () => {
  it("accepts an optional configured ask wait on Chat tool calls", () => {
    const schema = component("StudioChatToolCall");
    const call = { id: "ask-1", name: "ask_agent", arguments: null, ok: true, result: null, error: null };
    expect(validateStudioJsonSchema(schema, call, document)).toEqual([]);
    expect(validateStudioJsonSchema(schema, { ...call, askWait: { timeoutMs: 3000, limit: 2 } }, document)).toEqual([]);
    expect(validateStudioJsonSchema(schema, { ...call, askWait: { timeoutMs: "3000", limit: 2 } }, document)).not.toEqual([]);
  });

  it("describes distro-specific system packages without requiring an imageDistro", () => {
    for (const build of [{}, { imageDistro: "debian", systemPackages: ["jq"] },
      { imageDistro: "wolfi", systemPackages: ["jq", "curl=8.10.1-r0"] }]) {
      expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], build })).toEqual([]);
    }
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], build: { imageDistro: "alpine" } })).not.toEqual([]);
  });

  it.each(["command", "install"] as const)("describes build.%s as exec-form argv, as the deploy build config accepts it", (key) => {
    const ok = (argv: unknown) => validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], build: { [key]: argv } });
    expect(ok(["npm", "run", "build"])).toEqual([]);
    expect(ok(["x".repeat(4096), ...Array.from({ length: 63 }, () => "x")])).toEqual([]);
    expect(ok([])).not.toEqual([]);
    expect(ok(["npm", 1])).not.toEqual([]);
    expect(ok([""])).not.toEqual([]);
    expect(ok(["x".repeat(4097)])).not.toEqual([]);
    expect(ok(Array.from({ length: 65 }, () => "x"))).not.toEqual([]);
    expect(ok("npm run build")).not.toEqual([]);
  });

  it("accept a valid body and name each way a known-bad one is wrong", () => {
    expect(validateStudioJsonSchema(component("StudioEntry"), validEntry, document)).toEqual([]);
    const bad = { ...validEntry, status: "maybe", fingerprint: "md5:x", extra: 1, runnable: "yes" } as Record<string, unknown>;
    delete bad.label;
    expect(validateStudioJsonSchema(component("StudioEntry"), bad, document).map((item) => item.path).sort()).toEqual([
      "$", "$.extra", "$.fingerprint", "$.runnable", "$.status"
    ]);
  });

  it("validates strict deploy requests, snapshots, phases and documented generic refusal codes", () => {
    const request = component("StudioDeployRequest"), snapshot = component("StudioDeploySnapshot");
    expect(validateStudioJsonSchema(request, {}, document)).toEqual([]);
    for (const body of [null, [], { project: "/not-accepted" }, { target: "local-docker" }]) {
      expect(validateStudioJsonSchema(request, body, document).length).toBeGreaterThan(0);
    }
    const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
    expect(validateStudioJsonSchema(snapshot, idle, document)).toEqual([]);
    expect(validateStudioJsonSchema(snapshot, { ...idle, state: "succeeded", logs: ["Checking health"], url: "http://127.0.0.1:4231" }, document)).toEqual([]);
    for (const bad of [{ ...idle, extra: true }, { ...idle, state: "cancelled" }, { ...idle, logs: ["raw diagnostic"] },
      { ...idle, attempt: -1 }, { ...idle, url: "http://127.0.0.1/?token=not-accepted" }]) {
      expect(validateStudioJsonSchema(snapshot, bad, document).length).toBeGreaterThan(0);
    }
    expect(checkResponse(document, "get", "/studio/v1/deploy", 403, "application/json",
      JSON.stringify({ error: { code: "invalid_request", message: "Deployment is unavailable here." } })).ok).toBe(true);
  });

  it("fail closed on a keyword the validator does not implement", () => {
    expect(() => validateStudioJsonSchema({ type: "string", contentEncoding: "base64" }, "x")).toThrow(StudioSchemaError);
    expect(() => validateStudioJsonSchema({ $ref: "#/components/schemas/Missing" }, {}, document)).toThrow("does not resolve");
    expect(() => validateStudioJsonSchema({ if: {} }, 1)).toThrow('unsupported JSON Schema keyword "if"');
  });

  it("every component schema uses only supported keywords", () => {
    for (const name of Object.keys(STUDIO_COMPONENT_SCHEMAS)) {
      expect(() => validateStudioJsonSchema(component(name), {}, document), name).not.toThrow();
    }
  });
});

describe("Studio OpenAPI document", () => {
  it.each([
    ["post", "/studio/v1/crons", "createCron"], ["post", "/studio/v1/threads/thread/crons", "createThreadCron"], ["delete", "/studio/v1/crons/cron", "deleteCron"]
  ] as const)("declares keyed %s %s", (method, path, operationId) => {
    const op = findOperation(method, path)!;
    expect(op.operationId).toBe(operationId);
    expect(op.parameters).toContainEqual(expect.objectContaining({ name: "Idempotency-Key", in: "header" }));
    expect(Object.keys(op.responses)).toEqual(method === "post" ? ["201", "400", "401", "403", "404", "409", "413", "422"] : ["200", "400", "401", "403", "404", "409", "422"]);
  });
  it("declares deleteRun key validation and conflict responses", () => {
    const operation = findOperation("delete", "/studio/v1/runs/finished")!;
    expect(operation.parameters).toContainEqual(expect.objectContaining({ name: "Idempotency-Key", in: "header" }));
    expect(Object.keys(operation.responses).sort()).toEqual(["200", "400", "401", "403", "404", "409", "422"]);
    for (const status of [400, 422]) expect(checkResponse(document, "delete", "/studio/v1/runs/finished", status,
      "application/json", JSON.stringify({ error: { code: "invalid_request", message: "refused" } })).ok).toBe(true);
  });
  it("declares each operation once, every response body is a component, every path parameter is in its path", () => {
    const ids = STUDIO_OPERATIONS.map((operation) => operation.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const operation of STUDIO_OPERATIONS) {
      for (const response of Object.values(operation.responses)) {
        if (response.body !== "html" && response.body !== "events" && response.body !== "script" && response.body !== "binary" && response.body !== "empty") {
          expect(STUDIO_COMPONENT_SCHEMAS[response.body], `${operation.operationId} ${response.body}`).toBeDefined();
        }
      }
      if (operation.requestBody !== undefined) expect(STUDIO_COMPONENT_SCHEMAS[operation.requestBody], operation.operationId).toBeDefined();
      for (const parameter of operation.parameters.filter((item) => item.in === "path")) expect(operation.path).toContain(`{${parameter.name}}`);
      // An unauthenticated operation takes no token, so it has no refusal to declare; every other operation can be refused.
      const tokenless = isPublicStudioOperation(operation) || operation.operationId === "readSharedRun";
      if (!tokenless) expect(operation.responses["403"], operation.operationId).toBeDefined();
      // Only the document, its page and the shared-run read are public; every other operation needs the token.
      expect(operation.responses["401"] === undefined, operation.operationId).toBe(tokenless);
    }
    expect(findOperation("get", "/studio/v1/entries/router/graph?xray=1")?.operationId).toBe("getEntryGraph");
    expect(findOperation("get", "/studio/v1/entries/router/extra")).toBeUndefined();
  });

  it("documents 403 for every operation that requires the deployment token", () => {
    for (const operation of STUDIO_OPERATIONS) {
      if (operation.responses["401"] !== undefined) expect(operation.responses["403"], operation.operationId).toBeDefined();
    }
  });

  it("pins the tokenless operations and the public docs' host or origin refusal", () => {
    const tokenless = STUDIO_OPERATIONS.filter((operation) => operation.responses["401"] === undefined);
    expect(tokenless.map((operation) => operation.operationId).sort()).toEqual(["getDocs", "getOpenApi", "readSharedRun"]);
    for (const operation of tokenless) {
      // The share-link read documents share-token refusals as 404; it has no documented 403.
      if (operation.operationId === "readSharedRun") continue;
      expect(operation.responses["403"], operation.operationId).toEqual({
        description: "The Host or Origin is not this local server or an allowed origin.", body: "StudioErrorBody"
      });
    }
  });

  it("checks status, content type and body of one response", () => {
    const body = JSON.stringify({ entries: [validEntry] });
    expect(checkResponse(document, "get", "/studio/v1/entries", 200, "application/json; charset=utf-8", body).ok).toBe(true);
    expect(checkResponse(document, "get", "/studio/v1/entries", 418, "application/json", body).violations[0]!.message).toBe("status 418 is not declared");
    expect(checkResponse(document, "get", "/studio/v1/entries", 200, "text/plain", body).ok).toBe(false);
    expect(checkResponse(document, "get", "/docs", 200, "text/html", "<!doctype html><p>x</p>").ok).toBe(true);
    expect(checkResponse(document, "get", "/docs", 200, "text/html", "{}").ok).toBe(false);
  });

  it("the checked-in openapi/ files are exactly what this package generates", () => {
    for (const [name, content] of Object.entries(studioGeneratedArtifacts())) {
      const file = readFileSync(new URL(`../../openapi/${name}`, import.meta.url), "utf8");
      expect(file, `openapi/${name} is stale: node dist/conformance/cli.js openapi --out openapi`).toBe(content);
    }
  });
});
