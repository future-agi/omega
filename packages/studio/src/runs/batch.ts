// Parse the entire batch before dispatch; each item uses the ordinary stateless background start.
import type { JsonValue } from "@omega/core";
import { parseStudioEntryRunRequest, StudioProtocolError } from "@omega/studio-protocol";
import { assertServerChatTurn } from "../chat/server-turns.js";
import { parseJsonBody, readBody } from "../http/body.js";
import type { StudioRouteContext } from "../routes/route.js";
import { assertKeepDecided, startStudioV1RunFromRequest, statelessPlacement } from "../threads/run-start.js";
import { idempotencyKeyOf, setBatchKey } from "../threads/idempotency.js";
import { receipted } from "../receipts/write-receipts.js";

export async function startStudioRunBatch(context: StudioRouteContext): Promise<void> {
  const body = parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
  if (typeof body !== "object" || body === null || Array.isArray(body) ||
      Object.keys(body).some(key => key !== "runs") || !Object.hasOwn(body, "runs")) {
    throw new StudioProtocolError("invalid_request", "Batch body must contain only runs", 400, { path: "$.runs" });
  }
  const items: unknown = Reflect.get(body, "runs");
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
    throw new StudioProtocolError("invalid_request", "runs must contain 1 to 100 run requests", 400, { path: "$.runs" });
  }
  const requests = items.map((item, index) => {
    try {
      const request = parseStudioEntryRunRequest(item);
      assertServerChatTurn(request.input);
      return request;
    } catch (error) {
      if (!(error instanceof StudioProtocolError) || error.code === "provider_file_id_not_allowed") throw error;
      const field = error.details?.field;
      const suffix = typeof error.details?.path === "string" ? error.details.path.replace(/^\$/, "")
        : typeof field === "string" ? `.${field}` : "";
      // A run request's own refusal (a field a run takes no part in) keeps its code, as on the other run routes.
      const code = error.code === "mcp_servers_not_allowed" || error.code === "invalid_run" || error.code === "subagent_model_invalid"
        ? error.code : "invalid_request";
      throw new StudioProtocolError(code, error.message, 400, { ...error.details, path: `$.runs[${index}]${suffix}` });
    }
  });
  assertKeepDecided(context, requests);
  // Stable per-item keys retain admitted progress if a later item cannot start. Fingerprint the WHOLE
  // batch so changing any item with the same key conflicts before starting anything new.
  const key = idempotencyKeyOf(context.req.headers);
  const runs: unknown[] = [];
  let receiptHeaders: Record<string, string> = {};
  const reply = { ...context.reply, json: (_status: number, value: unknown, headers = {}) => { runs.push(value); receiptHeaders = headers; } };
  for (const [index, request] of requests.entries()) {
    const headers: typeof context.req.headers = { ...context.req.headers, prefer: "respond-async" };
    if (key !== undefined) setBatchKey(headers, key, index);
    const req = Object.assign(Object.create(context.req) as typeof context.req, { headers });
    context.res.removeHeader("idempotent-replayed");
    const placed = statelessPlacement(request);
    await receipted({ method: "POST", path: "/studio/v1/runs/batch", group: "api", operationId: "createRunBatch",
      handle: item => startStudioV1RunFromRequest(item, placed.threadId, placed.request, body as JsonValue) }, { ...context, req, reply });
  }
  // The single header points to the last item's receipt; every run has its own durable audit row.
  delete receiptHeaders.location;
  context.reply.json(200, { runs }, receiptHeaders);
}
