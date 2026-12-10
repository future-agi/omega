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
