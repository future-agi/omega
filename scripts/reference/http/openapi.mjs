/**
 * OpenAPI 3.1 for `omega web`, built from the routes read out of the source (routes.mjs), and a thin
 * bridge for the omega-ee server document, which is only ever read from a file path the caller passes.
 */
import { cmp } from "../cli/shard-io.mjs";
import { readFileSync } from "node:fs";

const unknownSchema = {};

const pascal = (path) => path.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join("");

function bodySchema(fields) {
  return {
    type: "object",
    properties: Object.fromEntries(fields.map((f) => [f.name, unknownSchema])),
    ...(fields.some((f) => !f.optional) ? { required: fields.filter((f) => !f.optional).map((f) => f.name) } : {})
  };
}

function responseObject(response) {
  const description = response.status === "200" ? "OK" : response.status === "400" ? "Bad request" : response.status === "403" ? "Forbidden" : response.status === "500" ? "Server error" : "Response";
  if (response.contentType === "text/html") return { description, content: { "text/html": { schema: { type: "string" } } } };
  if (response.keys.length === 0) return { description };
  return {
    description,
    content: {
      [response.contentType ?? "application/json"]: {
        schema: {
          type: "object",
          properties: Object.fromEntries(response.keys.map((k) => [k.name, unknownSchema])),
          required: response.keys.filter((k) => !k.optional).map((k) => k.name)
        }
      }
    }
  };
}

/** Deterministic: paths and methods in route order sorted by path then method. */
export function webOpenApi({ routes, version }) {
  const paths = {};
  for (const route of [...routes].sort((a, b) => cmp(a.path, b.path) || cmp(a.method, b.method))) {
    const operation = {
      operationId: `web${route.method[0]}${route.method.slice(1).toLowerCase()}${pascal(route.path) || "Root"}`,
      summary: route.summary.split(/(?<=[.!?])\s/)[0] || undefined,
      description: route.summary || undefined,
      "x-omega-source": `${route.source.path}:${route.source.line}`,
      responses: Object.fromEntries(
        (route.responses.length > 0 ? route.responses : [{ status: "200", keys: [] }]).map((r) => [r.status, responseObject(r)])
      )
    };
    if (route.requestBody) {
      operation.requestBody = { required: false, content: { "application/json": { schema: bodySchema(route.requestBody) } } };
    }
    (paths[route.path] ??= {})[route.method.toLowerCase()] = operation;
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "omega web (local chat GUI server)",
      version: version ?? "0.0.0",
      description:
        "Routes of the dependency-free local server started by `omega web`. It binds 127.0.0.1 by default and has no authentication; requests whose Host or Origin is not the server itself are refused with 403. Generated from packages/cli/src/web-command.ts."
    },
    servers: [{ url: "http://127.0.0.1:{port}", variables: { port: { default: "0", description: "--port; 0 lets the OS pick a free port" } } }],
    paths
  };
}

/** Read an OpenAPI document the caller produced elsewhere (omega-ee's omegaServerOpenApiDocument()). */
export function readExternalOpenApi(file) {
  const document = JSON.parse(readFileSync(file, "utf8"));
  if (typeof document.openapi !== "string" || !document.paths || typeof document.paths !== "object") {
    throw new Error(`${file} is not an OpenAPI 3 JSON document (missing "openapi" or "paths")`);
  }
  const operations = Object.values(document.paths).reduce(
    (n, item) => n + Object.keys(item).filter((k) => ["get", "put", "post", "delete", "patch", "head", "options"].includes(k)).length,
    0
  );
  return { document, paths: Object.keys(document.paths).length, operations };
}
