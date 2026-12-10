import { StudioProtocolError } from "@omega/studio-protocol";
import { decodePathSegment, drainRequest, parseJsonBody, readBody } from "../http/body.js";
import { runMemoryStore } from "./memory-store.js";
import type { StudioRoute } from "./route.js";

export const memoryWriteRoutes: readonly StudioRoute[] = [{
  method: "POST", path: "/studio/v1/runs/{runId}/memory", group: "api", operationId: "createRunMemory",
  handle: async (context) => {
    const body = parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
    const invalid = () => new StudioProtocolError("invalid_request", "Provide content (1–10000 characters), up to 20 tags (64 characters each), and a writable scope.", 400);
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((key) => !["content", "tags", "scope"].includes(key))) throw invalid();
    const content = Object.hasOwn(body, "content") ? (body as { content: unknown }).content : undefined;
    const tags = Object.hasOwn(body, "tags") ? (body as { tags: unknown }).tags : undefined;
    const requestedScope = Object.hasOwn(body, "scope") ? (body as { scope: unknown }).scope : "session";
    if (typeof content !== "string" || content.trim().length < 1 || content.length > 10_000) throw invalid();
    if (tags !== undefined && (!Array.isArray(tags) || tags.length > 20 || tags.some((tag) => typeof tag !== "string" || tag.length > 64))) throw invalid();
    const memory = await runMemoryStore(context);
    if (memory === undefined) throw new StudioProtocolError("memory_unavailable", "This entry does not expose its memory store here.", 409);
    const scope = memory.writableScopes.find((value) => value === requestedScope);
    if (scope === undefined) throw invalid();
    context.reply.json(201, await memory.write({ kind: "create", body: { scope, content: content.trim(), tags: Array.isArray(tags) ? tags : [] } }));
  }
}, {
  method: "PATCH", path: "/studio/v1/runs/{runId}/memory/{recordId}", group: "api", operationId: "updateRunMemory",
  handle: async (context) => {
    const recordId = decodePathSegment(context.params.recordId ?? "", "memory record id");
    const body = parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
    const invalid = () => new StudioProtocolError("invalid_request", "Provide content (1–10000 characters) or up to 20 tags (64 characters each).", 400);
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length === 0 || Object.keys(body).some((key) => key !== "content" && key !== "tags")) throw invalid();
    const content = Object.hasOwn(body, "content") ? (body as { content: unknown }).content : undefined;
    const tags = Object.hasOwn(body, "tags") ? (body as { tags: unknown }).tags : undefined;
    if (content !== undefined && (typeof content !== "string" || content.length < 1 || content.length > 10_000)) throw invalid();
    if (tags !== undefined && (!Array.isArray(tags) || tags.length > 20 || tags.some((tag) => typeof tag !== "string" || tag.length > 64))) throw invalid();
    const memory = await runMemoryStore(context);
    if (memory === undefined) throw new StudioProtocolError("memory_unavailable", "This entry does not expose its memory store here.", 409);
    context.reply.json(200, await memory.write({ kind: "update", id: recordId,
      body: { ...(typeof content === "string" ? { content } : {}), ...(Array.isArray(tags) ? { tags } : {}) } }));
  }
}, {
  method: "DELETE", path: "/studio/v1/runs/{runId}/memory/{recordId}", group: "api", operationId: "deleteRunMemory",
  handle: async (context) => {
    const recordId = decodePathSegment(context.params.recordId ?? "", "memory record id");
    await drainRequest(context.req);
    const memory = await runMemoryStore(context);
    if (memory === undefined) throw new StudioProtocolError("memory_unavailable", "This entry does not expose its memory store here.", 409);
    context.reply.json(200, await memory.write({ kind: "delete", id: recordId }));
  }
}];
