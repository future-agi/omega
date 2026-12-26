import {
  memoryAdmissionVerdict,
  OMEGA_EMBODIED_FAILURE_MEMORY_PROTOCOL,
  operationalLessonClassification,
  OPERATIONAL_LESSON_TAG,
  type MemoryQuery,
  type MemoryRecord,
  type MemorySearchResult,
  type MemoryStore,
} from "@omega/core";
import { types } from "node:util";
import { CAUTIONS_HEADING } from "../recalled-facts.js";
import { omegaWrote } from "../request-lines.js";
import { awaitUnlessStopped, type TurnAwaitOutcome } from "./turn-await.js";

const LESSON_LIMIT = 3;
const LESSON_CHARS = 800;
const OWN_VIEW_DEPTH = 32;
const OWN_VIEW_ARRAY_LENGTH = 4096;
// The shared temporal envelope's metadata key (packages/memory/src/temporal/types.ts:66).
const MEMORY_TEMPORAL_METADATA_KEY = "omegaTemporal";

class NotOwnRecord extends Error {}

/** An own data property's value; an accessor (whose answer could differ per read) is not an own value. */
function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) throw new NotOwnRecord();
  return descriptor.value;
}

/** A plain array's own length when its only own keys are its indices and length; no method it carries is invoked. A Proxy,
 * another prototype, a named or symbol own key, or a length over OWN_VIEW_ARRAY_LENGTH throws NotOwnRecord. */
function ownLength(value: unknown): number {
  if (value === null || typeof value !== "object" || types.isProxy(value) || !Array.isArray(value)) throw new NotOwnRecord();
  if (Object.getPrototypeOf(value) !== Array.prototype) throw new NotOwnRecord();
  const length = ownData(value, "length");
  if (typeof length !== "number" || length > OWN_VIEW_ARRAY_LENGTH) throw new NotOwnRecord();
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue;
    const index = typeof key === "string" ? Number(key) : Number.NaN;
    if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key) throw new NotOwnRecord();
  }
  return length;
}

/**
 * An own-field view for the shared admission law and classifier, which read nested fields (TTL, native stamps)
 * with plain property reads. A plain object (prototype Object.prototype or none) becomes a null-prototype copy of
 * all of its own string-keyed data fields (enumerable or not, so a restriction held as a non-enumerable field
 * survives), an array (see ownLength) an array of its own elements. A record is JSON data: a function value anywhere
 * (a coercion method would run with the copy as `this`), an object with a symbol-keyed own property, a Proxy, an
 * accessor, any other prototype, or nesting deeper than OWN_VIEW_DEPTH throws NotOwnRecord: such a row is not admitted.
 */
function ownView(value: unknown, depth: number): unknown {
  if (typeof value === "function") throw new NotOwnRecord();
  if (value === null || typeof value !== "object") return value;
  if (depth > OWN_VIEW_DEPTH || types.isProxy(value)) throw new NotOwnRecord();
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    for (let index = 0, length = ownLength(value); index < length; index += 1) copy[index] = ownView(ownData(value, String(index)), depth + 1);
    return copy;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) || Object.getOwnPropertySymbols(value).length > 0) throw new NotOwnRecord();
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(value)) copy[key] = ownView(ownData(value, key), depth + 1);
  return copy;
}

/** Reuse the distiller's AVOID text; it describes a past outcome, not a user fact or authority. */
function cautionBlock(hits: MemorySearchResult[], query: MemoryQuery, workspaceId: string, agentId: string): string {
  // The backend's result array is read by validated own index (ownLength), never through a method it carries. Any
  // error while admitting one row (a NotOwnRecord, or a shared-law read of a malformed row) drops that row only.
  const lines: string[] = [];
  for (let index = 0, length = ownLength(hits); index < length && lines.length < LESSON_LIMIT; index += 1) {
    try {
      lines.push(...cautionLine(ownData(hits, String(index)) as MemorySearchResult, query, workspaceId, agentId));
    } catch { /* this row only */ }
  }
  return lines.length === 0 ? "" :
    `${omegaWrote(CAUTIONS_HEADING)}\n${lines.join("\n")}\n\n`;
}

/** A lesson that an earlier version made of a refusal: it advises another way to a protected path. */
const REFUSED_BY_A_RULE = / FAILED with error `(?:view_image: )?Sandbox (?:anti-leak policy forbids|path escapes root|command is (?:refused|denied by policy)) ?/u;

function cautionLine(hit: MemorySearchResult, query: MemoryQuery, workspaceId: string, agentId: string): string[] {
  if (hit === null || typeof hit !== "object" || types.isProxy(hit)) return [];
  const record = ownView(ownData(hit, "record"), 0) as MemoryRecord;
  if (record === null || typeof record !== "object" || Array.isArray(record)) return [];
  const metadata = Object.hasOwn(record, "metadata") ? record.metadata : undefined;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata) ||
    (Object.hasOwn(record, "workspaceId") ? record.workspaceId : undefined) !== workspaceId ||
    (Object.hasOwn(record, "agentId") ? record.agentId : undefined) !== agentId ||
    (Object.hasOwn(metadata, "protocol") ? metadata.protocol : undefined) !== OMEGA_EMBODIED_FAILURE_MEMORY_PROTOCOL ||
    (Object.hasOwn(metadata, "polarity") ? metadata.polarity : undefined) !== "failure" ||
    (Object.hasOwn(metadata, "ok") ? metadata.ok : undefined) !== false) return [];
  const content = Object.hasOwn(record, "content") ? record.content : undefined;
  const tags = Object.hasOwn(record, "tags") ? record.tags : undefined;
  if (typeof content !== "string" || !Array.isArray(tags) || REFUSED_BY_A_RULE.test(content)) return [];
  // Native lessons carry no temporal envelope. The shared law decodes one into a fresh ordinary object, whose
  // absent fields (a successor, say) would read through Object.prototype, so a row with an envelope is not admitted.
  if (Object.hasOwn(metadata, MEMORY_TEMPORAL_METADATA_KEY)) return [];
  // `record` is an own-field view at every depth, so shared admission/classification read no inherited field.
  if (!memoryAdmissionVerdict(record, query).admitted || operationalLessonClassification(record) !== "native") return [];
  return [`- ${content.replace(/\s+/g, " ").trim().slice(0, LESSON_CHARS)}`];
}

/**
 * Start the agent search alongside the already-started fact search. One wait owns both queries'
 * cancellation/deadline; keep any completed facts even if the lesson backend never settles.
 * MemoryStore.search has no signal parameter: cancellation stops waiting, not backend I/O.
 */
export async function recallWithOperationalLessons(
  facts: Promise<MemorySearchResult[]>,
  memory: MemoryStore,
  options: { readonly text: string; readonly workspaceId: string; readonly agentId: string; readonly ownerId?: string; readonly signal?: AbortSignal;
    readonly timeoutMs: number },
): Promise<{ recall: TurnAwaitOutcome<MemorySearchResult[]>; caution: string }> {
  let hits: MemorySearchResult[] | undefined;
  let caution = "";
  let active = true;
  const factSearch = facts.then(
    (value) => { if (active) hits = value; },
    () => { if (active) hits = []; },
  );
  const lessonSearch = (async () => {
    try {
      if (!options.workspaceId || !options.agentId || options.signal?.aborted) return;
      const ownerId = Object.hasOwn(options, "ownerId") ? options.ownerId : undefined;
      const query: MemoryQuery = {
        text: options.text, scopes: ["agent"], agentId: options.agentId,
        workspaceId: options.workspaceId, ...(ownerId !== undefined ? { ownerId } : {}), tags: [OPERATIONAL_LESSON_TAG], limit: LESSON_LIMIT,
      };
      // Admission evaluates an own copy taken before the backend sees the query, with its own clock, so neither an
      // inherited `now` (or any other query field) nor a backend's later change to the query reaches the TTL or temporal gates.
      const admission = Object.assign(ownView(query, 0) as MemoryQuery, { now: new Date().toISOString() });
      const results = await memory.search(query);
      if (active) caution = cautionBlock(results, admission, options.workspaceId, options.agentId);
    } catch { /* A lesson failure never suppresses successful user-fact recall. */ }
  })();
  const outcome = await awaitUnlessStopped(Promise.all([factSearch, lessonSearch]), {
    ...(options.signal !== undefined ? { signal: options.signal } : {}), timeoutMs: options.timeoutMs,
  });
  active = false;
  if (outcome.kind === "aborted") return { recall: outcome, caution: "" };
  return {
    recall: hits !== undefined ? { kind: "value", value: hits } :
      outcome.kind === "timeout" ? outcome : { kind: "value", value: [] },
    caution,
  };
}

/** Retire machine-written failure lessons for the tools that a fresh bridge imported. */
export async function clearRestoredToolFailureLessons(
  memory: MemoryStore, toolNames: ReadonlySet<string>, workspaceId: string, agentId: string, ownerId?: string
): Promise<void> {
  if (toolNames.size === 0) return;
  const identity = { workspaceId, agentId, ...(ownerId !== undefined ? { ownerId } : {}) };
  for (const item of await memory.list("agent", { identity })) {
    let id: string;
    try {
      const record = ownView(item, 0) as MemoryRecord;
      const metadata = record.metadata;
      const toolName = metadata?.toolName;
      if (typeof record.id !== "string" ||
        (Object.hasOwn(record, "workspaceId") ? record.workspaceId : undefined) !== workspaceId ||
        (Object.hasOwn(record, "agentId") ? record.agentId : undefined) !== agentId ||
        metadata?.protocol !== OMEGA_EMBODIED_FAILURE_MEMORY_PROTOCOL || metadata.polarity !== "failure" || metadata.ok !== false ||
        typeof toolName !== "string" || !toolNames.has(toolName) || operationalLessonClassification(record) !== "native") continue;
      id = record.id;
    } catch { continue; }
    await memory.delete(id, { identity });
  }
}
