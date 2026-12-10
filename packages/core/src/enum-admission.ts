/**
 * Write-side admission for enum-valued fields.
 *
 * A store whose loader validates an enum but whose creator does not is a silent
 * data-loss machine: the write succeeds and exits 0, the record reaches disk, and
 * the next read drops it because the value is not in the allowed set. The record
 * is present in the file and absent from every listing, with nothing to explain it.
 *
 * The rule is that both sides check the SAME list. This module is the typed
 * rejection the write side owes the caller: it names the field, the offending
 * value and the values that would have been accepted.
 */
export class EnumValueError extends Error {
  readonly field: string;
  readonly value: unknown;
  readonly allowed: readonly string[];

  constructor(input: {
    readonly subject: string;
    readonly field: string;
    readonly value: unknown;
    readonly allowed: readonly string[];
  }) {
    super(`${input.subject} ${input.field} is not supported: ${formatEnumValue(input.value)}. Allowed values: ${input.allowed.join(", ")}.`);
    this.name = "EnumValueError";
    this.field = input.field;
    this.value = input.value;
    this.allowed = input.allowed;
  }
}

export function isEnumValueError(value: unknown): value is EnumValueError {
  return value instanceof EnumValueError;
}

/**
 * Rejects the first value outside `allowed`. Use the very list the loader's type
 * guard uses, so the two sides can never drift apart.
 */
export function assertAllowedEnumValues<T extends string>(input: {
  readonly subject: string;
  readonly field: string;
  readonly values: readonly unknown[];
  readonly allowed: readonly T[];
}): void {
  for (const value of input.values) {
    if (!input.allowed.includes(value as T)) {
      throw new EnumValueError({
        subject: input.subject,
        field: input.field,
        value,
        allowed: input.allowed
      });
    }
  }
}

/** Single-value form of {@link assertAllowedEnumValues}. */
export function assertAllowedEnumValue<T extends string>(input: {
  readonly subject: string;
  readonly field: string;
  readonly value: unknown;
  readonly allowed: readonly T[];
}): void {
  assertAllowedEnumValues({ ...input, values: [input.value] });
}

function formatEnumValue(value: unknown): string {
  return typeof value === "string" ? `"${value}"` : JSON.stringify(value) ?? String(value);
}
