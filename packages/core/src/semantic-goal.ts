import type { ContentPart } from "./types.js";

const DEFAULT_MAX_CHARACTERS = 12_000;
const MAX_DESCRIPTOR_CHARACTERS = 96;
const MAX_EVENT_PAYLOAD_KEYS = 16;
const TRUNCATION_MARKER = "[…semantic goal truncated…]";

interface HeadTailCollector {
  append(value: string): void;
  finish(): string;
}

/**
 * Project provider-facing input into bounded text for semantic control-plane consumers.
 *
 * Binary-part data/URL fields, part metadata, and event payload values deliberately never cross
 * this boundary. User-authored text remains semantic content and is retained within the bound. The
 * model provider still receives the original ContentPart[]; this projection is only for goals,
 * recall queries, and memory records that need meaning rather than transport bytes.
 */
export function projectSemanticGoal(
  input: string | readonly ContentPart[],
  maxCharacters: number = DEFAULT_MAX_CHARACTERS
): string {
  const collector = headTailCollector(maxCharacters);
  if (typeof input === "string") {
    collector.append(input);
    return collector.finish();
  }

  let hasSegment = false;
  const appendSegment = (segment: string): void => {
    if (segment.length === 0) return;
    if (hasSegment) collector.append("\n");
    collector.append(segment);
    hasSegment = true;
  };

  for (const part of input) {
    if (part.type === "text") {
      appendSegment(part.text);
      continue;
    }
    if (part.type === "event") {
      appendSegment(eventPlaceholder(part));
      continue;
    }

    if (part.type === "search_result") {
      appendSegment(`[search_result: ${boundedDescriptor(part.title, "untitled")}]`);
      continue;
    }

    const mimeType = boundedDescriptor(part.mimeType, "unknown");
    const source =
      part.data !== undefined && part.url !== undefined
        ? "embedded+url"
        : part.data !== undefined
          ? "embedded"
          : part.url !== undefined
            ? "url"
            : "unspecified";
    appendSegment(`[${part.type} mime=${JSON.stringify(mimeType)} source=${source}]`);
  }

  return collector.finish();
}

function eventPlaceholder(part: Extract<ContentPart, { readonly type: "event" }>): string {
  const name = boundedDescriptor(part.name, "unnamed");
  try {
    const keys = Object.keys(part.payload).sort();
    const displayedKeys = keys
      .slice(0, MAX_EVENT_PAYLOAD_KEYS)
      .map((key) => boundedDescriptor(key, "unnamed"));
    const truncated = keys.length > displayedKeys.length ? " payloadKeysTruncated=true" : "";
    return `[event name=${JSON.stringify(name)} payloadKeys=${JSON.stringify(displayedKeys)} payloadKeyCount=${keys.length}${truncated}]`;
  } catch {
    return `[event name=${JSON.stringify(name)} payloadKeys=[] payloadKeyCount=0 payloadKeysUnavailable=true]`;
  }
}

function boundedDescriptor(value: string | undefined, fallback: string): string {
  const normalized = value?.replace(/\s+/gu, " ").trim() ?? "";
  if (normalized.length === 0) return fallback;
  if (normalized.length <= MAX_DESCRIPTOR_CHARACTERS) return normalized;
  return `${textStart(normalized, MAX_DESCRIPTOR_CHARACTERS - 1)}…`;
}

/** Keep deterministic head and tail evidence without ever materializing the full joined input. */
function headTailCollector(requestedMaxCharacters: number): HeadTailCollector {
  const maxCharacters = Number.isFinite(requestedMaxCharacters)
    ? Math.max(0, Math.floor(requestedMaxCharacters))
    : DEFAULT_MAX_CHARACTERS;
  const availableCharacters = Math.max(0, maxCharacters - TRUNCATION_MARKER.length);
  const headCharacters = Math.ceil(availableCharacters / 2);
  const tailCharacters = Math.floor(availableCharacters / 2);
  let observedCharacters = 0;
  let withinLimit = "";
  let head = "";
  let tail = "";

  return {
    append(value: string) {
      if (value.length === 0) return;

      if (observedCharacters <= maxCharacters) {
        const remainingProbeCharacters = maxCharacters + 1 - withinLimit.length;
        if (remainingProbeCharacters > 0) {
          withinLimit += value.slice(0, remainingProbeCharacters);
        }
      }
      observedCharacters = Math.min(maxCharacters + 1, observedCharacters + value.length);

      if (head.length < headCharacters) {
        head += value.slice(0, headCharacters - head.length);
      }
      if (tailCharacters > 0) {
        tail = value.length >= tailCharacters
          ? value.slice(-tailCharacters)
          : `${tail}${value}`.slice(-tailCharacters);
      }
    },
    finish() {
      if (observedCharacters <= maxCharacters) return withinLimit;
      if (maxCharacters <= TRUNCATION_MARKER.length) {
        return TRUNCATION_MARKER.slice(0, maxCharacters);
      }
      // Cut between whole characters: some providers refuse a request with half an emoji in it.
      return `${head.replace(/[\uD800-\uDBFF]$/, "")}${TRUNCATION_MARKER}${tail.replace(/^[\uDC00-\uDFFF]/, "")}`;
    }
  };
}
// Imported last (imports are hoisted) so the lines above do not move.
import { textStart } from "./society-text-cut.js";
