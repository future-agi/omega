/**
 * The importer boundary for the release-pinned forged-context engine.
 * Keep that engine byte-identical: mask before returning any failure to its consumers.
 * Successful authored data is not a diagnostic; failure envelopes are.
 */
import {
  compileForgedBody as compileRaw,
  forgedBodySymbol as symbolRaw,
  forgedBodyParses as parsesRaw,
  forgedContextReport as reportRaw,
  forgedContextsCreated,
  FORGED_CONTEXT_OPTIONS,
  type ForgedCallable,
  type ForgedContextReport
} from "./forged-context.js";
import { maskedErrorText, withKnownValueErrorSnapshot } from "./known-value-error-text.js";

export { forgedContextsCreated, FORGED_CONTEXT_OPTIONS };
export type { ForgedCallable, ForgedContextReport };

// The wrapper must not lose the engine's callable -> context-report identity.
const originals = new WeakMap<ForgedCallable, ForgedCallable>();
const ERRORS: Record<string, new (message: string) => Error> = {
  Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError
};

/** Choose the constructor AFTER masking the name, exactly as the former settle did. */
function throwMasked(error: unknown): never {
  if (typeof error === "string") throw maskedErrorText(error);
  if (error === null || (typeof error !== "object" && typeof error !== "function")) throw error;
  // Never access properties or call String() on a non-host-realm object: a forged-realm Error
  // can execute arbitrary toString()/getters on the host event loop outside the vm timeout.
  if (!(error instanceof Error)) {
    const fallback = new Error("Tool failed with an error that could not be rendered.");
    fallback.stack = `${fallback.name}: ${fallback.message}`;
    throw fallback;
  }
  const message = maskedErrorText(error);
  let name = "Error";
  try {
    const candidate: unknown = Reflect.get(error, "name");
    if (typeof candidate === "string") name = maskedErrorText(candidate);
  } catch { /* no upstream getter or prototype is retained */ }
  const safe = new (Object.hasOwn(ERRORS, name) ? ERRORS[name]! : Error)(message);
  if (safe.name !== name) safe.name = name;
  const joined = `${safe.name}: ${safe.message}`;
  const rendered = maskedErrorText(joined);
  if (rendered !== joined) { safe.name = ""; safe.message = rendered; }
  // No incoming frames, cause, properties, or source text cross this boundary.
  safe.stack = rendered;
  throw safe;
}

/** Both sync throws and async rejections are guarded before a consumer receives the callable's result. */
function invoke<T>(work: () => T, captureReturn: () => void): T {
  try {
    let value: T;
    try { value = work(); } finally { captureReturn(); }
    // The pinned engine returns local Promises, never a foreign thenable or callable result.
    if (value instanceof Promise) {
      const result = value.then((resolved: unknown) => projectResult(resolved)).catch(throwMasked);
      void result.catch(() => undefined); // retain the engine's dropped-promise guarantee
      return result as T;
    }
    return projectResult(value);
  } catch (error) { return throwMasked(error); }
}

/**
 * Run the caller's serializer exactly once, outside the pinned engine. It only receives
 * JSON-decoded data, so a hostile message getter/toString cannot escape its serializer catch.
 * The second stringify in the engine visits data only, not the caller's getters/toJSON again.
 */
function prepareInput(input: Parameters<ForgedCallable>[0]): Parameters<ForgedCallable>[0] {
  if (input === undefined) return input;
  let text: string | undefined;
  try { text = JSON.stringify(input); }
  catch (error) { throw new TypeError(`the forged tool's input is not JSON-serialisable: ${maskedErrorText(error)}`); }
  // Preserve the pinned engine's rejection of a defined input whose JSON is undefined.
  if (text === undefined) return { toJSON() { return undefined; } } as unknown as Parameters<ForgedCallable>[0];
  return JSON.parse(text) as Parameters<ForgedCallable>[0];
}

export function compileForgedBody(code: string): ForgedCallable | null {
  return atBoundary(() => {
    const original = compileRaw(code);
    if (original === null) return null;
    const callable: ForgedCallable = (input) => atBoundary(() => original(prepareInput(input)));
    originals.set(callable, original);
    return callable;
  });
}

export function forgedBodySymbol(code: string): string | undefined {
  return atBoundary(() => symbolRaw(code));
}

export function forgedBodyParses(code: string): boolean {
  return atBoundary(() => parsesRaw(code));
}

export function forgedContextReport(fn: unknown): ForgedContextReport | undefined {
  return reportRaw(typeof fn === "function" ? originals.get(fn as ForgedCallable) ?? fn : fn);
}

/** Retain entry and synchronous engine-return admissions before exposing a later rejection. */
function atBoundary<T>(work: () => T): T {
  return withKnownValueErrorSnapshot((captureReturn) => invoke(work, captureReturn));
}

/** Only engine-decoded JSON reaches this projector; never traverse successful object data. */
function projectResult<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item: unknown) => projectResult(item)) as T;
  if (value === null || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  const error = Object.hasOwn(object, "error") ? object["error"] : undefined;
  const failed = (Object.hasOwn(object, "ok") && object["ok"] === false) ||
    (Object.hasOwn(object, "passed") && object["passed"] === false) ||
    (typeof error === "string" && error.length > 0) || (error !== null && typeof error === "object");
  return failed ? diagnostic(object) as T : value;
}

function diagnostic(value: unknown): unknown {
  if (typeof value === "string") return maskedErrorText(value);
  if (typeof value === "number") {
    const text = String(value);
    const safe = text.length < 8 ? text : maskedErrorText(text);
    return safe === text ? value : safe;
  }
  if (Array.isArray(value)) return value.map(diagnostic);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(out, key.length < 8 ? key : maskedErrorText(key), {
      value: diagnostic(Reflect.get(value, key)), enumerable: true, configurable: true, writable: true
    });
  }
  return out;
}
