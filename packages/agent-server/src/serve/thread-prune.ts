import { parseStudioThreadPrune, StudioProtocolError, type StudioThreadDeleted, type StudioThreadPruned, type StudioThreadPruneResult } from "@omega/studio-protocol";
import type { IncomingMessage } from "node:http";
import type { ServeMount, ServeMountContext } from "./mounts/types.js";
import { forwardTraceContext, receiptActor } from "./mounts/studio.js";

const PATH = "/studio/v1/threads/prune";

/** The front admits pruneThreads once; every item, for either strategy, also receives native DELETE authorization with fresh metadata. */
export const threadPruneMount: ServeMount = {
  name: "thread-prune",
  matches: request => request.method === "POST" && request.pathname === PATH,
  access: () => "token",
  async handle(context) {
    try {
      const request = parseStudioThreadPrune(await readJson(context.req));
      const receiptFailed: string[] = [], deleted: StudioThreadDeleted[] = [], pruned: StudioThreadPruned[] = [], skipped: Array<StudioThreadPruneResult["skipped"][number]> = [];
      // Every id is decided before the first one is touched, with the same action table, principal and bindThreadResourceAuth
      // resolver as the public DELETE. A refused id, whatever the policy status, is skipped as thread_not_found exactly like a
      // missing one: no policy status or reason escapes, and nothing is changed for it. A non-ok answer from the upstream part
      // way through the loop is returned as it is, and the earlier ids stay removed.
      const refusedIds = new Set<string>();
      for (const threadId of request.threadIds)
        if (await context.authorize("DELETE", `/studio/v1/threads/${encodeURIComponent(threadId)}`) !== undefined) refusedIds.add(threadId);
      for (const threadId of request.threadIds) {
        if (refusedIds.has(threadId)) { skipped.push({ threadId, code: "thread_not_found" }); continue; }
        const headers = new Headers({ authorization: `Bearer ${context.upstream.token}`, "content-type": "application/json" });
        const scope = Object.hasOwn(context, "threadScope") ? context.threadScope : undefined;
        if (scope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(scope));
        const actor = receiptActor(Object.hasOwn(context, "principal") ? context.principal : undefined);
        if (actor !== undefined) headers.set("x-omega-actor", actor);
        forwardTraceContext(headers, context.req.headers);
        // Delegate to prune, not DELETE: the principal scope is checked under admission and cleanup headers cannot apply.
        const response = await fetch(`http://${context.upstream.host}:${context.upstream.port}${PATH}`, {
          method: "POST", headers, body: JSON.stringify({ threadIds: [threadId], strategy: request.strategy, ...(request.updatedBefore === undefined ? {} : { updatedBefore: request.updatedBefore }) }), redirect: "error"
        });
        const result: unknown = await response.json();
        if (!response.ok) { context.sendJson(response.status, result, false, context.cors); return; }
        if (typeof result !== "object" || result === null || !Object.hasOwn(result, "deleted") || !Object.hasOwn(result, "skipped"))
          throw new Error("Invalid prune response");
        const page = result as StudioThreadPruneResult;
        if (!Array.isArray(page.deleted) || !Array.isArray(page.skipped)) throw new Error("Invalid prune response");
        if (request.strategy === "keep_latest" && !Array.isArray(page.pruned)) throw new Error("Invalid prune response");
        deleted.push(...page.deleted); skipped.push(...page.skipped); pruned.push(...(page.pruned ?? []));
        // Only forwarded: the in-process Studio already logged each receipt failure (thread id and error code) to this server's log.
        if (Object.hasOwn(page, "receiptFailed")) {
          const failed: unknown = page.receiptFailed;
          if (!Array.isArray(failed) || !failed.every(id => typeof id === "string")) throw new Error("Invalid prune response");
          receiptFailed.push(...(failed as string[]));
        }
      }
      context.sendJson(200, {
        ...(request.strategy === "delete" ? { deleted, skipped, prunedCount: deleted.length } : { deleted, skipped, prunedCount: pruned.length, pruned }),
        ...(receiptFailed.length > 0 ? { receiptFailed } : {})
      } satisfies StudioThreadPruneResult, false, context.cors);
    } catch (error) {
      context.req.resume();
      if (error instanceof StudioProtocolError) context.sendJson(error.status, error.toJSON(), false, context.cors);
      else context.sendError(500, "server_error", "The thread prune request failed on this server.", context.cors);
    }
  }
};

/** Headers for a mount's own request to Studio: its token, the caller's thread scope, actor and trace context. */
export function studioHeaders(context: ServeMountContext, json: boolean): Headers {
  const headers = new Headers({ authorization: `Bearer ${context.upstream.token}` });
  if (json) headers.set("content-type", "application/json");
  const scope = Object.hasOwn(context, "threadScope") ? context.threadScope : undefined;
  if (scope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(scope));
  const actor = receiptActor(Object.hasOwn(context, "principal") ? context.principal : undefined);
  if (actor !== undefined) headers.set("x-omega-actor", actor);
  forwardTraceContext(headers, context.req.headers);
  return headers;
}

export interface PrunedThread {
  readonly deleted: readonly StudioThreadDeleted[];
  readonly skipped: ReadonlyArray<StudioThreadPruneResult["skipped"][number]>;
  /** Studio refused the batch: its status and body go to the caller unchanged. */
  readonly failed?: { readonly status: number; readonly body: unknown };
}

/**
 * One thread of a batch: authorized as the public DELETE (a refused or unknown id is the same `thread_not_found` skip, with
 * no policy reason), then deleted through Studio's prune under the caller's scope. `scope` overrides the request's own.
 */
export async function pruneAuthorizedThread(context: ServeMountContext, threadId: string, scope?: Readonly<Record<string, string>>, updatedBefore?: string): Promise<PrunedThread> {
  // authorize uses the same action table, principal and bindThreadResourceAuth resolver as the public DELETE.
  // No policy refusal reason/status escapes into the batch: forbidden and unknown ids have identical shapes.
  if (await context.authorize("DELETE", `/studio/v1/threads/${encodeURIComponent(threadId)}`) !== undefined)
    return { deleted: [], skipped: [{ threadId, code: "thread_not_found" }] };
  const headers = studioHeaders(scope === undefined ? context : { ...context, threadScope: scope }, true);
  // Delegate to prune, not DELETE: the principal scope is checked under admission and cleanup headers cannot apply.
  const response = await fetch(`http://${context.upstream.host}:${context.upstream.port}${PATH}`, {
    method: "POST", headers, body: JSON.stringify({ threadIds: [threadId], strategy: "delete", ...(updatedBefore === undefined ? {} : { updatedBefore }) }), redirect: "error"
  });
  const result: unknown = await response.json();
  if (!response.ok) return { deleted: [], skipped: [], failed: { status: response.status, body: result } };
  if (typeof result !== "object" || result === null || !Object.hasOwn(result, "deleted") || !Object.hasOwn(result, "skipped"))
    throw new Error("Invalid prune response");
  const page = result as StudioThreadPruneResult;
  if (!Array.isArray(page.deleted) || !Array.isArray(page.skipped)) throw new Error("Invalid prune response");
  return { deleted: page.deleted, skipped: page.skipped };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > 1_048_576) throw new StudioProtocolError("body_too_large", "Prune request body is too large", 413);
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new StudioProtocolError("invalid_request", "Prune requires a JSON object", 400); }
}
