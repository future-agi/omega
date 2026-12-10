/**
 * Per-kind event validation and the shared normalization helpers.
 *
 * These are pure functions over the event model: they fail closed with typed
 * {@link MemoryEventLogError} codes and normalize optional fields, but never touch the log,
 * persistence, or hashing.
 */

import { fail } from "./errors.js";
import { CONTENT_KINDS, EVENT_SOURCES, type MemoryEventContent, type MemoryEventKind, type MemoryEventProducer, type MemoryEventProducerInput } from "./types.js";
import type { OmegaMemoryScopeRef } from "../contracts.js";

export function isContentKind(kind: MemoryEventKind): boolean {
  return CONTENT_KINDS.includes(kind);
}

export function normalizeProducer(producer: MemoryEventProducerInput): MemoryEventProducer {
  if (producer === undefined || typeof producer !== "object") {
    fail("MEV_INVALID_PRODUCER", "MemoryEvent requires a producer.");
  }
  if (!EVENT_SOURCES.includes(producer.source)) {
    fail("MEV_INVALID_PRODUCER", `MemoryEvent producer.source must be one of: ${EVENT_SOURCES.join(", ")}.`, { source: String(producer.source) });
  }
  const producerId = optionalText(producer.id);
  if (producerId === undefined) {
    fail("MEV_INVALID_PRODUCER", "MemoryEvent producer.id is required.");
  }
  return compact({
    id: producerId,
    source: producer.source,
    name: optionalText(ownField(producer, "name")), // the producer's own fields: none comes from a prototype
    agentId: optionalText(ownField(producer, "agentId")),
    processId: optionalText(ownField(producer, "processId")),
    metadata: ownField(producer, "metadata")
  }) as MemoryEventProducer;
}

export function normalizeContent(content: MemoryEventContent | undefined): MemoryEventContent | undefined {
  if (content === undefined) {
    return undefined;
  }
  const text = optionalText(content.text);
  const hasData = content.data !== undefined && Object.keys(content.data).length > 0;
  if (text === undefined && !hasData) {
    return undefined;
  }
  return compact({
    text,
    data: hasData ? content.data : undefined
  }) as MemoryEventContent;
}

export function requireScope(scope: OmegaMemoryScopeRef): OmegaMemoryScopeRef {
  if (scope === undefined || typeof scope !== "object") {
    fail("MEV_INVALID_SCOPE", "MemoryEvent requires a scope ref.");
  }
  if (optionalText(scope.id) === undefined) {
    fail("MEV_INVALID_SCOPE", "MemoryEvent scope requires an id.");
  }
  if (optionalText(scope.scope) === undefined) {
    fail("MEV_INVALID_SCOPE", "MemoryEvent scope requires a scope kind.");
  }
  return scope;
}

export function requiredConfigText(value: string | undefined, field: string): string {
  const text = value?.trim() ?? "";
  if (text.length === 0) {
    fail("MEV_INVALID_TRANSLATOR_CONFIG", `${field} is required.`);
  }
  return text;
}

export function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text && text.length > 0 ? text : undefined;
}

export function uniqueStrings(values: readonly string[] | undefined): readonly string[] | undefined {
  if (values === undefined) {
    return undefined;
  }
  const output = Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
  return output.length > 0 ? output : undefined;
}

export function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

// The own-property read (P-POLL B2): a tenancy field only a prototype holds is absent.
import { ownField } from "../internal/own-fields.js";
