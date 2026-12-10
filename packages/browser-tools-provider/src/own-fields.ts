/**
 * The regular-expression helpers a redaction decides with (P-POLL B2.5, R57-1).
 *
 * The same code as the helpers of the same names in packages/core/src/own-fields.ts, cut down to the two this package
 * calls: a package may not import another package's sources, and scripts/no-proto-reads.config.json names the helper
 * names the scanner accepts. `RegExp.prototype` stays unfrozen, so the page-log redactor calls these instead of
 * `.replace(re, ...)` or `.exec(...)`, whose answer a later change to `RegExp.prototype` could choose.
 */

/**
 * A data property descriptor with no prototype (P-POLL B2 close-out). A descriptor is an ordinary object, so a literal
 * `{ value, writable }` also holds whatever `get`, `set`, `value` or flag `Object.prototype` holds, and
 * `Object.defineProperty` then throws (an accessor and a value at once) or takes the inherited flag. Built with no
 * prototype, the descriptor holds exactly these four fields.
 */
function dataDescriptor(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const descriptor = Object.create(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.writable = writable;
  descriptor.enumerable = enumerable;
  descriptor.configurable = configurable;
  return descriptor;
}

// Regular-expression methods captured when this module loads (P-POLL B2.5, R57-1). `RegExp.prototype` stays unfrozen,
// so code in the process can replace `exec`, a flag getter or a `Symbol.replace` method and choose what every
// `re.exec(x)` or `x.replace(re, y)` answers. A check that decides a redaction calls these instead. Omega's entry
// points load their module graph before they freeze, so the capture comes before any tool, plugin or forged code runs.
// A pattern is copied per call with its `exec` and flags as own data properties, so the built-in algorithms read nothing
// a later change to `RegExp.prototype` controls.
const CapturedRegExp = RegExp;
const capturedApply = Reflect.apply;
const capturedDefine = Object.defineProperty;
const regExpProto = RegExp.prototype;
const capturedExec = regExpProto.exec;
const capturedReplace = regExpProto[Symbol.replace];
// Each flag getter reads the pattern's own internal slot; the `flags` getter would read the others through the
// prototype, so the flags are rebuilt from these, in the order `flags` writes them.
const FLAG_LETTERS = [["hasIndices", "d"], ["global", "g"], ["ignoreCase", "i"], ["multiline", "m"], ["dotAll", "s"],
  ["unicode", "u"], ["unicodeSets", "v"], ["sticky", "y"]] as const;
const flagGetters = FLAG_LETTERS.flatMap(([name, letter]) => {
  const getter = Object.getOwnPropertyDescriptor(regExpProto, name)?.get;
  return getter === undefined ? [] : [[name, letter, getter] as const];
});
const sourceGetter = Object.getOwnPropertyDescriptor(regExpProto, "source")!.get!;

function guardedCopy(pattern: RegExp): RegExp {
  const own: Record<string, unknown> = Object.create(null);
  let flags = "";
  for (const [name, letter, getter] of flagGetters) {
    const on = capturedApply(getter, pattern, []) === true;
    own[name] = on;
    if (on) flags += letter;
  }
  own.flags = flags;
  own.source = capturedApply(sourceGetter, pattern, []);
  const copy = new CapturedRegExp(own.source as string, flags);
  capturedDefine(copy, "exec", dataDescriptor(capturedExec, false, false, false));
  for (const [name, value] of Object.entries(own)) capturedDefine(copy, name, dataDescriptor(value, false, false, false));
  copy.lastIndex = pattern.lastIndex;
  return copy;
}

/** `pattern.exec(value)` through the method captured at load. */
export function regExpExec(pattern: RegExp, value: string): RegExpExecArray | null {
  const copy = guardedCopy(pattern);
  const result = capturedApply(capturedExec, copy, [value]) as RegExpExecArray | null;
  if (copy.lastIndex !== pattern.lastIndex) pattern.lastIndex = copy.lastIndex;
  return result;
}

/** `value.replace(pattern, replacement)` through `RegExp.prototype[Symbol.replace]` captured at load. */
export function regExpReplace(value: string, pattern: RegExp, replacement: string | ((substring: string, ...args: any[]) => string)): string {
  const copy = guardedCopy(pattern);
  const result = capturedApply(capturedReplace, copy, [value, replacement]) as string;
  if (copy.lastIndex !== pattern.lastIndex) pattern.lastIndex = copy.lastIndex; // as the built-in leaves it (a global pattern: 0)
  return result;
}
