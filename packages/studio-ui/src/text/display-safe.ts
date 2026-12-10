// Display projections only. Never feed the returned text into an edit, identifier, decision or execution payload.
const displayBrand: unique symbol = Symbol("DisplayText");
const partsBrand: unique symbol = Symbol("DisplayParts");
const rawBrand: unique symbol = Symbol("RawZone");
const issued = new WeakSet<object>();
const issuer = Object.freeze({});
export type DisplayPolicy = "single-line" | "multiline";
class ProjectedText {
  private readonly [displayBrand] = true;
  constructor(token: object, readonly text: string, readonly changed: boolean, readonly policy: DisplayPolicy) {
    if (token !== issuer) throw new Error("Unissued display value");
    issued.add(this); Object.freeze(this);
  }
}
// Only this module has the class value/constructor. The private unique-symbol member prevents structural forgery.
export type DisplayText = ProjectedText;
export type DisplaySafeText = DisplayText;
export interface DisplayParts extends ReadonlyArray<DisplayText> { readonly [partsBrand]: true; readonly changed: boolean }
export type DisplayContent = DisplayText | DisplayParts;
export interface DisplaySafeOptions { readonly multiline?: boolean }
export type RawKind = "payload" | "identity" | "navigation" | "editable";
export interface RawZone<T, K extends RawKind = RawKind> { readonly [rawBrand]: true; readonly value: T; readonly zone: K }
/** Explicit, non-string transport. No sanitizer or serialization touches raw-zone bytes. */
export function rawZone<T, K extends RawKind>(value: T, zone: K): RawZone<T, K> {
  return Object.freeze({ [rawBrand]: true as const, value, zone });
}
export const HIDDEN_CONTROL_WARNING = "this request contains hidden control characters";
const REPLACEMENT = " � ";

function hidden(code: number, character: string, multiline: boolean): boolean {
  return (code < 0x20 && !(multiline && (code === 0x09 || code === 0x0a))) ||
    (code >= 0x7f && code <= 0x9f) || (code >= 0xd800 && code <= 0xdfff) || /\p{Cf}/u.test(character);
}

/** One separated marker per non-printing code point. Never interpret escape sequences: their printable
 * introducers, bodies and terminators are evidence too. Iteration keeps valid surrogate pairs intact. */
export function displaySafe(value: string, { multiline = false }: DisplaySafeOptions = {}): DisplayText {
  const parts: string[] = [];
  for (const character of value) {
    parts.push(hidden(character.codePointAt(0)!, character, multiline) ? REPLACEMENT : character);
  }
  const text = parts.join("");
  return new ProjectedText(issuer, text, text !== value, multiline ? "multiline" : "single-line");
}

/** Composition retains issued parts, their policies and their original change flags. It never joins or reprojects. */
export function displayParts(...values: readonly DisplayContent[]): DisplayParts {
  const parts: DisplayText[] = [];
  for (const value of values) parts.push(...displayItems(value));
  const result = Object.assign(parts, { [partsBrand]: true as const, changed: parts.some((part) => part.changed) });
  issued.add(result); return Object.freeze(result);
}

/** The typed leaf's only read boundary. Runtime provenance also rejects spreads/Reflect/JavaScript lookalikes.
 * Decision-region files must not import this function (source guard); only display-leaf may unwrap for output. */
export function displayItems(value: DisplayContent): readonly DisplayText[] {
  if (!issued.has(value)) throw new Error("Unissued display value");
  return value instanceof ProjectedText ? [value] : value;
}

/** Metadata stays inside the display boundary too; callers never structurally unwrap a brand. */
export function displayChanged(value: DisplayContent | undefined): boolean { return value !== undefined && value.changed; }

/** Selection predicate only; does not flatten display parts into reusable raw text. */
export function displayNonempty(value: DisplayContent): boolean { return displayItems(value).some((part) => part.text !== ""); }

/** Inspect the original JSON/draft before JSON.stringify, trimming or clipping loses the signal. Never rewrite it. */
export function hasHiddenControls(value: unknown, options: DisplaySafeOptions = {}): boolean {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") { if (displaySafe(item, options).changed) return true; }
    else if (item !== null && typeof item === "object" && !seen.has(item)) {
      seen.add(item);
      for (const [key, child] of Object.entries(item)) {
        if (displaySafe(key).changed) return true;
        pending.push(child);
      }
    }
  }
  return false;
}

/** JSON editors only: inspect the value that would be submitted, or literal text while parsing fails.
 * Ordinary text editors use displaySafe(text, { multiline: true }).changed, never JSON decoding. */
export function editableTextHasHiddenControls(text: string): boolean {
  try { return hasHiddenControls(JSON.parse(text), { multiline: true }); }
  catch { return displaySafe(text, { multiline: true }).changed; }
}

/** JSON display only: project each serialized key/string independently. No whole-object projection. */
export function displaySafeJson(value: unknown): DisplayParts {
  if (value === null || typeof value !== "object") return displayParts(displaySafe(JSON.stringify(value) ?? "null"));
  if (Array.isArray(value)) {
    return displayParts(displaySafe("["), ...value.flatMap((item, index) => [displaySafe(index === 0 ? "" : ","), displaySafeJson(item)]), displaySafe("]"));
  }
  return displayParts(displaySafe("{"), ...Object.entries(value).flatMap(([key, child], index) => [
    displaySafe(index === 0 ? "" : ","), displaySafe(JSON.stringify(key)), displaySafe(":"), displaySafeJson(child)
  ]), displaySafe("}"));
}

interface ProblemParts { readonly path: string; readonly message: string }
/** Raw map values/pointers stay authoritative; display fields are independent, not reconstructed by splitting. */
class DisplayProblemMap extends Map<string, string> {
  private readonly parts = new Map<string, ProblemParts>();
  constructor(problems: readonly ProblemParts[], pointer: (path: string) => string) {
    super();
    for (const { path, message } of problems) {
      const key = pointer(path);
      this.set(key, `${path} ${message}`);
      this.parts.set(key, { path, message });
    }
  }
  displayAt(key: string): DisplayParts {
    const raw = this.get(key) ?? "", parts = this.parts.get(key);
    if (parts === undefined || raw !== `${parts.path} ${parts.message}`) return displayParts(displaySafe(raw, { multiline: true }));
    return displayParts(displaySafe(parts.path), displaySafe(" "), displaySafe(parts.message, { multiline: true }));
  }
}
export function displaySafeProblemMap(problems: readonly ProblemParts[], pointer: (path: string) => string): ReadonlyMap<string, string> {
  return new DisplayProblemMap(problems, pointer);
}
export function displaySafeProblem(problems: ReadonlyMap<string, string>, path: string): DisplayParts {
  return problems instanceof DisplayProblemMap ? problems.displayAt(path) : displayParts(displaySafe(problems.get(path) ?? "", { multiline: true }));
}
