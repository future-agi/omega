/**
 * `--repeats N` or `--repeats=N`, read the same way by `omega workflow eval`, `omega optimize`,
 * `omega workflow optimize` and `omega experiment run`. Each caller words and reports its own refusal.
 */
export type RepeatsArg =
  /** `repeats` is absent when the flag is. */
  | { readonly ok: true; readonly repeats?: number }
  /** `value` is absent when the flag has no value: it ends the arguments, is empty, or another flag follows. */
  | { readonly ok: false; readonly value?: string };

/** Reads `--repeats N` or `--repeats=N` from the arguments; a value must be a positive integer in decimal digits. */
export function repeatsFromArgs(args: readonly string[]): RepeatsArg {
  const inline = args.find((arg) => arg.startsWith("--repeats="));
  const index = args.indexOf("--repeats");
  if (inline === undefined && index < 0) {
    return { ok: true };
  }
  const value = inline !== undefined ? inline.slice("--repeats=".length) : args[index + 1];
  if (value === undefined || value === "" || value.startsWith("--")) {
    return { ok: false };
  }
  const repeats = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(repeats) || repeats < 1) {
    return { ok: false, value };
  }
  return { ok: true, repeats };
}
