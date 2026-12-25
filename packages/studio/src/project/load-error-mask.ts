// A load error without the values of the project's env: one concern. An error's words come from the project's code, or name what
// it was given, so they can hold such a value. The server masks its bodies as it sends them; the terminal prints an entry's
// error as the project holds it. So the project holds it masked: whoever shows it, says the same.

import type { StudioEntryLoadError } from "@omega/studio-protocol";

export function withMaskedLoadErrors<Entry extends { readonly loadError?: StudioEntryLoadError }>(
  entries: readonly Entry[],
  mask: (text: string) => string,
): Entry[] {
  return entries.map((entry) => {
    const error = entry.loadError;
    if (error === undefined) return entry;
    const hint = error.hint === null ? null : mask(error.hint);
    return { ...entry, loadError: { ...error, message: mask(error.message), hint } };
  });
}
