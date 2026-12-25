// A load error without the values of the project's env: one concern. An error's words come from the project's code, or name what
// it was given, so they can hold such a value. The server masks its bodies as it sends them; the terminal prints an entry's
// error as the project holds it. So the project holds it masked: whoever shows it, says the same.

import type { StudioEntryLoadError } from "@omega/studio-protocol";
import { createExactValueRedactor, type StudioSecretValues } from "../http/redaction.js";

/** The set's mask, and each line of a value that has several: a load error keeps only the first line of a message. */
function maskOf(secrets: StudioSecretValues): (text: string) => string {
  const lines = secrets
    .values()
    .filter((value) => value.includes("\n"))
    .flatMap((value) => value.split("\n").map((line) => line.trim()));
  const maskLines = createExactValueRedactor(lines);
  return (text) => maskLines(secrets.redact(text));
}

export function withMaskedLoadErrors<Entry extends { readonly loadError?: StudioEntryLoadError }>(
  entries: readonly Entry[],
  secrets: StudioSecretValues,
): Entry[] {
  const mask = maskOf(secrets);
  return entries.map((entry) => {
    const error = entry.loadError;
    if (error === undefined) return entry;
    const hint = error.hint === null ? null : mask(error.hint);
    return { ...entry, loadError: { ...error, message: mask(error.message), hint } };
  });
}
