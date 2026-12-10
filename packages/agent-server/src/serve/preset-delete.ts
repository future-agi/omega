import { StudioProtocolError, type StudioPresetDeleted, type StudioThreadDeleted, type StudioThreadPruneResult } from "@omega/studio-protocol";
import type { ServeMount } from "./mounts/types.js";
import { pruneAuthorizedThread, studioHeaders } from "./thread-prune.js";

/** `/studio/v1/presets/{id}`: exactly one nonempty segment after `presets`. */
function isPresetPath(pathname: string): boolean {
  const parts = pathname.split("/");
  return parts.length === 5 && parts[0] === "" && parts[1] === "studio" && parts[2] === "v1" && parts[3] === "presets" && parts[4] !== "";
}
const THREADS = "/studio/v1/threads";
/** The most thread pages one preset deletion reads (200 threads each); a longer list is refused before anything is deleted. */
const DEFAULT_MAX_PAGES = 500;

/**
 * `DELETE /studio/v1/presets/{id}?deleteThreads=true` on the public listener. The front has already admitted deletePreset
 * (assistants:delete). Every thread of the preset is then listed under the caller's read scope, authorized per id as
 * deleteThread (threads:delete) and deleted through Studio's prune; the preset goes last, through Studio without the flag.
 * Any other query is Studio's own to answer.
 */
export function createPresetDeleteMount(options: { readonly maxPages?: number } = {}): ServeMount {
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  return {
  name: "preset-delete",
  matches: request => request.method === "DELETE" && isPresetPath(request.pathname) && request.search === "?deleteThreads=true",
  access: () => "token",
  async handle(context) {
    try {
      const base = `http://${context.upstream.host}:${context.upstream.port}`;
      const target = `${base}${context.pathname}`;
      // The preset must exist before any thread is touched; Studio's refusal passes through unchanged.
      const found = await fetch(target, { method: "GET", headers: studioHeaders(context, false), redirect: "error" });
      const preset: unknown = await found.json();
      if (!found.ok) { context.sendJson(found.status, preset, false, context.cors); return; }
      const presetId = (preset as { id?: unknown }).id;
      if (typeof presetId !== "string") throw new Error("Invalid preset response");
      const deleted: StudioThreadDeleted[] = [], skipped: Array<StudioThreadPruneResult["skipped"][number]> = [];
      // The caller's read scope for threads. A caller who may not list them cannot have the threads deleted, so the whole
      // request is refused before the preset or any thread is touched (never a 200 that hides the skipped thread step).
      const listed = await context.authorizeScoped?.("GET", THREADS) ?? { refused: 403 as const };
      if (listed.refused !== undefined) {
        context.sendError(403, "forbidden", "Deleting a preset's threads needs permission to list threads; nothing was deleted.", context.cors);
        return;
      }
      // `null` means a malformed or unscopable scope: refuse fail-closed, like the cron routes, before anything is listed or deleted.
      const listedScope = Object.hasOwn(listed, "scope") ? listed.scope : undefined;
      if (listedScope === null) {
        context.sendError(403, "forbidden", "The thread list's authorization scope is invalid; nothing was deleted.", context.cors);
        return;
      }
      {
        const scope = listedScope;
        const headers = studioHeaders(scope === undefined ? context : { ...context, threadScope: scope }, false);
        const ids: string[] = [];
        let offset = 0;
        let more = true;
        for (let page = 0; page < maxPages && more; page++) {
          const response = await fetch(`${base}${THREADS}?preset=${encodeURIComponent(presetId)}&select=id&limit=200&offset=${offset}`, { headers, redirect: "error" });
          const body: unknown = await response.json();
          if (!response.ok) { context.sendJson(response.status, body, false, context.cors); return; }
          const list = body as { threads?: Array<{ id?: unknown }>; nextOffset?: unknown };
          if (!Array.isArray(list.threads)) throw new Error("Invalid thread list response");
          for (const thread of list.threads) if (typeof thread.id === "string") ids.push(thread.id);
          if (typeof list.nextOffset !== "number") more = false;
          else offset = list.nextOffset;
        }
        if (more) throw new StudioProtocolError("invalid_request", "This preset has more threads than one request deletes; delete some threads first. Nothing was deleted.", 409);
        for (const threadId of ids) {
          const outcome = await pruneAuthorizedThread(context, threadId, scope);
          if (outcome.failed !== undefined) {
            // Not atomic: say which threads this request already deleted, and leave the preset in place.
            const body = typeof outcome.failed.body === "object" && outcome.failed.body !== null && !Array.isArray(outcome.failed.body) ? outcome.failed.body : { error: outcome.failed.body };
            context.sendJson(outcome.failed.status, { ...body, threads: { deleted, skipped, prunedCount: deleted.length } }, false, context.cors);
            return;
          }
          deleted.push(...outcome.deleted); skipped.push(...outcome.skipped);
        }
      }
      const removed = await fetch(target.replace(/\?.*$/, ""), { method: "DELETE", headers: studioHeaders(context, false), redirect: "error" });
      const result: unknown = await removed.json();
      if (!removed.ok) { context.sendJson(removed.status, result, false, context.cors); return; }
      context.sendJson(200, { ...(result as StudioPresetDeleted), threads: { deleted, skipped, prunedCount: deleted.length } }, false, context.cors);
    } catch (error) {
      context.req.resume();
      if (error instanceof StudioProtocolError) context.sendJson(error.status, error.toJSON(), false, context.cors);
      else context.sendError(500, "server_error", "The preset delete request failed on this server.", context.cors);
    }
  }
  };
}

export const presetDeleteMount: ServeMount = createPresetDeleteMount();
