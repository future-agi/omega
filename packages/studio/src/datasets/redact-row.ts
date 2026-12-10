// A dataset row is written as Studio shows it: one concern. A dataset file is the developer's to read,
// edit and commit, so it must never hold a manifest env value in the clear (a tool or model output may echo
// one back). Every row Studio writes passes the redactor every response body passes, so the file holds
// exactly what `GET /datasets/{name}` and the sheet show. Strings are redacted one by one (object keys
// included), so the row keeps its JSON shape whatever characters a value holds.

import { assertJsonDepth, STUDIO_MAX_JSON_DEPTH, StudioProtocolError, type JsonValue } from "@omega/studio-protocol";
import type { StudioRedactor } from "../http/redaction.js";
import type { StudioDatasetRowInput } from "./store.js";

/** The row with every manifest env value in its input and output replaced by the redaction placeholder. */
export function redactDatasetRow(row: StudioDatasetRowInput, redact: StudioRedactor): StudioDatasetRowInput {
  return {
    input: redactJson(row.input, redact), output: row.output === null ? null : redactJson(row.output, redact), source: row.source,
    ...(row.split === undefined ? {} : { split: row.split })
  };
}

export function redactJson(value: JsonValue, redact: StudioRedactor, maxDepth = STUDIO_MAX_JSON_DEPTH): JsonValue {
  assertJsonDepth(value, maxDepth);
  return redactAtDepth(value, redact, 1, maxDepth);
}

function redactAtDepth(value: JsonValue, redact: StudioRedactor, depth: number, maxDepth: number): JsonValue {
  if (typeof value === "string") return redact(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > maxDepth) {
    throw new StudioProtocolError("invalid_request", `JSON nesting depth exceeds maximum of ${maxDepth}`, 400);
  }
  if (Array.isArray(value)) return value.map((item) => redactAtDepth(item, redact, depth + 1, maxDepth));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactAtDepth(item as JsonValue, redact, depth + 1, maxDepth)]));
}
