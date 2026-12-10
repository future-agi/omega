// The root `GET /openapi.json` of omega serve: the LangGraph-wire routes (LANGGRAPH_ROUTES) only, so a generated LangGraph
// client or an API explorer can read what a deployment answers. The document is open (no credential), so it names nothing
// else: no custom route, mount prefix, deployment name, revision, server version or internal operation name. Pure: built
// only from the route table. Bodies are generic JSON: a field Studio does not hold is never invented (translate.ts). The
// Studio document (/studio/v1/openapi.json) is a separate document.

import { LANGGRAPH_ROUTES, type LangGraphRoute } from "./translate.js";

// LangGraph's own operation names; a route this table does not name gets a name derived from its method and path.
const OPERATION_NAMES: Readonly<Record<string, string>> = {
  "GET /ok": "ok", "GET /info": "info", "POST /assistants/search": "search_assistants", "GET /assistants/{assistant_id}": "get_assistant",
  "POST /threads": "create_thread", "POST /threads/search": "search_threads", "GET /threads/{thread_id}": "get_thread",
  "PATCH /threads/{thread_id}": "patch_thread", "DELETE /threads/{thread_id}": "delete_thread", "GET /threads/{thread_id}/state": "get_thread_state",
  "POST /threads/{thread_id}/history": "get_thread_history_post", "POST /threads/{thread_id}/runs": "create_run",
  "POST /threads/{thread_id}/runs/wait": "wait_run", "POST /threads/{thread_id}/runs/stream": "stream_run", "GET /threads/{thread_id}/runs": "list_runs",
  "GET /threads/{thread_id}/runs/{run_id}": "get_run", "POST /threads/{thread_id}/runs/{run_id}/cancel": "cancel_run",
  "GET /threads/{thread_id}/runs/{run_id}/join": "join_run", "GET /threads/{thread_id}/runs/{run_id}/stream": "join_run_stream",
  "POST /threads/{thread_id}/commands": "thread_commands", "POST /threads/{thread_id}/stream/events": "thread_stream_events"
};

const DETAIL = { $ref: "#/components/schemas/LangGraphDetail" };
// Every refusal the mount can give, each a `{detail}` body (langgraphDetail); a 204 and the stream answer carry no `{detail}`.
const ERRORS = { "400": "Bad Request", "401": "Unauthorized", "403": "Forbidden", "404": "Not Found", "409": "Conflict", "413": "Payload Too Large",
  "422": "Unprocessable Entity", "429": "Too Many Requests", "502": "Bad Gateway", "503": "Service Unavailable" } as const;
// What the mount answers with: a JSON array, or 204 with no body; every other route answers one JSON object (or a stream).
const ARRAYS = new Set(["POST /assistants/search", "POST /threads/search", "POST /threads/{thread_id}/history", "GET /threads/{thread_id}/runs", "POST /runs/batch", "POST /runs/crons/search"]);
// A count answers a bare integer.
const INTEGERS = new Set(["POST /assistants/count", "POST /threads/count", "POST /runs/crons/count"]);
const NO_CONTENT = new Set(["DELETE /assistants/{assistant_id}", "DELETE /threads/{thread_id}", "DELETE /threads/{thread_id}/runs/{run_id}", "POST /threads/{thread_id}/runs/{run_id}/cancel",
  "POST /runs/cancel", "PUT /store/items", "DELETE /store/items"]);
const SECURITY = [{ bearer: [] }, { apiKey: [] }];
const json = (schema: unknown, example?: unknown) => ({ "application/json": { schema, ...(example === undefined ? {} : { example }) } });

// A route the table does not name gets a name from its method and path, with the path's `_` kept apart from its separators.
const operationName = (method: string, pattern: string): string =>
  OPERATION_NAMES[`${method} ${pattern}`] ?? `${method.toLowerCase()}${pattern.replace(/_/g, "__").replace(/[^A-Za-z0-9_]+/g, "_")}`;
const pathParameters = (pattern: string) =>
  [...pattern.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ name, in: "path", required: true, schema: { type: "string" } }));
const errorResponses = () => Object.fromEntries(Object.entries(ERRORS).map(([status, description]) => [status, { description, content: json(DETAIL) }]));

function operationOf(route: LangGraphRoute): Record<string, unknown> {
  const streamed = route.pattern.endsWith("/stream") || route.pattern.endsWith("/stream/events");
  const probe = route.pattern === "/ok" ? { ok: true } : undefined;
  const key = `${route.method} ${route.pattern}`;
  const body = route.method === "POST" || route.method === "PATCH" || route.method === "PUT" || key === "DELETE /store/items";
  return {
    operationId: operationName(route.method, route.pattern),
    summary: `LangGraph ${route.method} ${route.pattern}`,
    tags: [route.pattern.split("/")[1] === "" || route.pattern === "/ok" || route.pattern === "/info" ? "meta" : route.pattern.split("/")[1]],
    parameters: pathParameters(route.pattern),
    ...(body ? { requestBody: { required: false, content: json({ type: "object" }) } } : {}),
    responses: {
      ...(NO_CONTENT.has(key) ? { "204": { description: "No Content" } }
        : { "200": { description: streamed ? "A LangGraph server-sent event stream" : "OK",
          content: streamed ? { "text/event-stream": { schema: { type: "string" } } }
            : json(ARRAYS.has(key) ? { type: "array", items: { type: "object" } } : INTEGERS.has(key) ? { type: "integer" } : { type: "object" }, probe) } }),
      ...errorResponses()
    },
    security: SECURITY
  };
}

/** The OpenAPI 3.1 document `GET /openapi.json` answers: LANGGRAPH_ROUTES and nothing else. */
export function langgraphOpenApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of LANGGRAPH_ROUTES) (paths[route.pattern] ??= {})[route.method.toLowerCase()] = operationOf(route);
  return {
    openapi: "3.1.0",
    info: {
      title: "Omega serve (LangGraph-compatible API)", version: "1",
      description: "The LangGraph-compatible routes of this omega serve deployment. " +
        "Send the deployment's bearer token as `Authorization: Bearer <token>` or `x-api-key`. Request and response bodies are JSON; Omega's own contract is /studio/v1/openapi.json."
    },
    paths,
    components: {
      schemas: { LangGraphDetail: { type: "object", properties: { detail: { type: "string" } }, required: ["detail"] } },
      securitySchemes: { bearer: { type: "http", scheme: "bearer" }, apiKey: { type: "apiKey", in: "header", name: "x-api-key" } }
    }
  };
}
