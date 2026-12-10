// `/studio/v1/prompts` (studio-prompt/1): a prompt hub for `omega prompt push|pull`. A push appends the next version of a prompt
// (built by core's createPromptVersion, so the local store and this one agree byte for byte), a tag is a movable pointer to a
// version, and history is append-only. Under `omega serve` a prompt belongs to the scope that created it: it is stored under
// (scope key, prompt id), so two scopes can each hold one id and a prompt of another scope answers as a missing one.

import {
  parseStudioPromptId, parseStudioPromptListQuery, parseStudioPromptTag, parseStudioPromptTagRequest, parseStudioPromptVersionRequest, StudioProtocolError,
  STUDIO_LOCAL_ACTOR, STUDIO_PROMPTS_PROTOCOL, type StudioPromptVersion, type StudioPromptVersionRequest
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { studioThreadScope, studioThreadStamp } from "../threads/thread-stamp.js";
import { UNCHANGED_UPDATES } from "../presets/unchanged-updates.js";
import { findSecret, refusedShape, secretInPrompt } from "./secret-shapes.js";
import { promptStampKey } from "./store.js";

const now = () => new Date().toISOString();
const promptIdOf = (context: StudioRouteContext) => parseStudioPromptId(decodePathSegment(context.params.promptId ?? "", "prompt id"));
const tagOf = (context: StudioRouteContext) => parseStudioPromptTag(decodePathSegment(context.params.tag ?? "", "tag"));
const versionAnswer = (version: StudioPromptVersion, created?: boolean) => ({ protocol: STUDIO_PROMPTS_PROTOCOL, version, ...(created === undefined ? {} : { created }) });

/** The caller's actor for a write: on omega serve one the request names (not the front's shared "user" label), else the local actor. */
function writer(context: StudioRouteContext): string {
  const actor = studioReceiptActor(context);
  if (context.state.identity?.mode === "serve" && (actor === STUDIO_LOCAL_ACTOR || actor === "user")) {
    throw new StudioProtocolError("actor_required", "Prompt writes on omega serve need a signed-in caller this server can name. This request has none.", 403);
  }
  return actor;
}

/** Whether every scope entry is an own, equal entry of the stamp. */
function covers(stamp: Readonly<Record<string, string>> | undefined, scope: Readonly<Record<string, string>>): boolean {
  return stamp !== undefined && Object.entries(scope).every(([key, value]) => Object.hasOwn(stamp, key) && stamp[key] === value);
}

/** The key a read or a tag write resolves through: the caller's scope, or the unstamped key without one (an empty scope is none). */
function readKey(context: StudioRouteContext): string {
  return promptStampKey(studioThreadScope(context));
}

/**
 * The key a creating write puts a prompt under and the stamp it records. A scoped caller's stamp must satisfy its scope (403 before
 * anything is written) and the prompt lives under the scope's key, so the caller reaches it again; without a scope, the stamp's key.
 */
function writeKey(context: StudioRouteContext): { readonly key: string; readonly stamp: Readonly<Record<string, string>> | undefined } {
  const stamp = studioThreadStamp(context), scope = studioThreadScope(context);
  const scoped = scope !== undefined && Object.keys(scope).length > 0;
  if (scoped && !covers(stamp, scope)) throw new StudioProtocolError("invalid_request", "A scoped caller's new prompt must be stamped for its scope; nothing was written.", 403);
  return { key: promptStampKey(scoped ? scope : stamp), stamp };
}

async function bodyOf(context: StudioRouteContext): Promise<unknown> {
  return parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
}

/** The secret values the server knows, as a check on one text. */
function knownSecret(context: StudioRouteContext): ((text: string) => boolean) | undefined {
  const redact = context.state.secrets?.redact;
  return redact === undefined ? undefined : (text) => redact(text) !== text;
}

async function createVersion(context: StudioRouteContext): Promise<void> {
  const actor = writer(context);
  const promptId = promptIdOf(context);
  const request = parseStudioPromptVersionRequest(await bodyOf(context));
  const found = findSecret(promptId, request, knownSecret(context));
  if (found !== undefined) throw secretInPrompt(found.field, found.shape);
  const { key, stamp } = writeKey(context);
  const { version, created } = context.state.devStore.prompts.push(key, stamp, promptId, request, actor, now());
  const answer = versionAnswer(version, created);
  // A push that changed nothing writes nothing, so no receipt claims a version was saved.
  if (!created) UNCHANGED_UPDATES.add(answer);
  context.reply.json(created ? 201 : 200, answer, created ? { location: `/studio/v1/prompts/${encodeURIComponent(promptId)}/versions/${encodeURIComponent(version.id)}` } : {});
}

function listPrompts(context: StudioRouteContext): void {
  const query = parseStudioPromptListQuery(context.url.searchParams, true);
  const page = context.state.devStore.prompts.prompts(readKey(context), query.limit, query.cursor, query.tag);
  context.reply.json(200, { protocol: STUDIO_PROMPTS_PROTOCOL, ...page });
}

function listVersions(context: StudioRouteContext): void {
  const promptId = promptIdOf(context);
  const query = parseStudioPromptListQuery(context.url.searchParams, false);
  context.reply.json(200, { protocol: STUDIO_PROMPTS_PROTOCOL, ...context.state.devStore.prompts.versions(readKey(context), promptId, query.limit, query.cursor) });
}

function getVersion(context: StudioRouteContext): void {
  const promptId = promptIdOf(context);
  const versionId = decodePathSegment(context.params.versionId ?? "", "version id");
  context.reply.json(200, versionAnswer(context.state.devStore.prompts.version(readKey(context), promptId, versionId)));
}

function listTags(context: StudioRouteContext): void {
  const promptId = promptIdOf(context);
  context.reply.json(200, { protocol: STUDIO_PROMPTS_PROTOCOL, promptId, tags: context.state.devStore.prompts.tags(readKey(context), promptId) });
}

function getTag(context: StudioRouteContext): void {
  const promptId = promptIdOf(context), tag = tagOf(context);
  context.reply.json(200, versionAnswer(context.state.devStore.prompts.tagged(readKey(context), promptId, tag)));
}

async function setTag(context: StudioRouteContext): Promise<void> {
  writer(context);
  const promptId = promptIdOf(context), tag = tagOf(context);
  const { versionId } = parseStudioPromptTagRequest(await bodyOf(context));
  const known = knownSecret(context), found = refusedShape(tag) ?? (known?.(tag) === true ? "secret" : undefined);
  if (found !== undefined) throw secretInPrompt("tag", found);
  context.state.devStore.prompts.setTag(readKey(context), promptId, tag, versionId, now());
  context.reply.json(200, { protocol: STUDIO_PROMPTS_PROTOCOL, promptId, tag, versionId });
}

function deleteTag(context: StudioRouteContext): void {
  writer(context);
  const promptId = promptIdOf(context), tag = tagOf(context);
  context.state.devStore.prompts.deleteTag(readKey(context), promptId, tag);
  context.reply.json(200, { protocol: STUDIO_PROMPTS_PROTOCOL, promptId, tag, deleted: true });
}

// The server applies withStudioWriteReceipts to the three writes with the rest of its route table.
export const promptRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/prompts", group: "api", operationId: "listPrompts", handle: listPrompts },
  { method: "GET", path: "/studio/v1/prompts/{promptId}/versions", group: "api", operationId: "listPromptVersions", handle: listVersions },
  { method: "POST", path: "/studio/v1/prompts/{promptId}/versions", group: "api", operationId: "createPromptVersion", handle: createVersion },
  { method: "GET", path: "/studio/v1/prompts/{promptId}/versions/{versionId}", group: "api", operationId: "getPromptVersion", handle: getVersion },
  { method: "GET", path: "/studio/v1/prompts/{promptId}/tags", group: "api", operationId: "listPromptTags", handle: listTags },
  { method: "GET", path: "/studio/v1/prompts/{promptId}/tags/{tag}", group: "api", operationId: "getPromptTag", handle: getTag },
  { method: "PUT", path: "/studio/v1/prompts/{promptId}/tags/{tag}", group: "api", operationId: "setPromptTag", handle: setTag },
  { method: "DELETE", path: "/studio/v1/prompts/{promptId}/tags/{tag}", group: "api", operationId: "deletePromptTag", handle: deleteTag }
];

