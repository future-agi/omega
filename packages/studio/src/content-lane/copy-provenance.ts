import type { JsonObject } from "@omega/core";

const KEY = "studioCopiedToolReviewForms";

/** Private copy provenance in the index's start metadata, separate from the input or the published metadata. */
export function copiedToolReviewForms(metadata: JsonObject | null | undefined): readonly string[] {
  const forms = metadata != null && Object.hasOwn(metadata, KEY) ? metadata[KEY] : undefined;
  return Array.isArray(forms) ? forms.filter((form): form is string => typeof form === "string") : [];
}

/** Preserve the source's write-once metadata, or its indexed input fallback if provenance needs a start record. */
export function copiedStartMetadataJson(
  startJson: string | undefined, inputJson: string, rewrite: (text: string) => string, toolReviewForms: readonly string[] = []
): string | null {
  const start = startJson === undefined ? undefined : (JSON.parse(startJson) as JsonObject | null) ?? undefined;
  const forms = [...new Set([...copiedToolReviewForms(start), ...toolReviewForms])];
  if (forms.length === 0) return startJson === undefined ? null : rewrite(startJson);
  const input = start === undefined ? JSON.parse(inputJson) as { readonly metadata?: JsonObject } : undefined;
  const metadata = start ?? (input !== undefined && Object.hasOwn(input, "metadata") ? input.metadata : undefined) ?? {};
  const copied = JSON.parse(rewrite(JSON.stringify(metadata))) as JsonObject;
  // Match literals from the source, even if one is itself a run or thread id.
  return JSON.stringify({ ...copied, [KEY]: forms });
}

/** Do not accept copy provenance through public start metadata. */
export function requestStartMetadata(metadata: JsonObject): JsonObject {
  if (!Object.hasOwn(metadata, KEY)) return metadata;
  const { [KEY]: _provenance, ...request } = metadata;
  return request;
}
