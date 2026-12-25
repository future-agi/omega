/*
 * A value that comes with a message, a plan or a record is text, never an option. The lists of options a worker is
 * started with are made through these two, and worker-option-lists.test.ts looks after that.
 */

/** `flag` with `value`, or nothing for a value the reader of the list does not take: none, or one that begins with `--`. */
export function forwardedText(flag: string, value: string | undefined): string[] {
  return value === undefined || value.startsWith("--") ? [] : [flag, value];
}

/** An id a worker cannot do without: refused when it begins with `--`. */
export function forwardedId(id: string): string {
  const refusal = idRefusal(id);
  if (refusal !== undefined) throw new Error(refusal);
  return id;
}

/** Why no worker can be started for `id`, or undefined when one can. */
export function idRefusal(id: string): string | undefined {
  return id.startsWith("--")
    ? `The id ${JSON.stringify(id)} begins with "--", as an option does, so no worker was started for it.`
    : undefined;
}

export function appendSingleValueFlags(target: string[], source: readonly string[], flags: readonly string[]): void {
  for (const flag of flags) {
    const value = valueAfter(source, flag);
    if (value !== undefined) {
      target.push(flag, value);
    }
  }
}

export function appendRepeatedValueFlags(target: string[], source: readonly string[], flags: readonly string[]): void {
  for (const flag of flags) {
    for (const value of valuesAfter(source, flag)) {
      target.push(flag, value);
    }
  }
}

export function appendBooleanFlags(target: string[], source: readonly string[], flags: readonly string[]): void {
  for (const flag of flags) {
    if (source.includes(flag)) {
      target.push(flag);
    }
  }
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}
