// Types for pollution-harness.mjs (plain JavaScript so the memory and core test runs both load it without a build).
export type PollutionMode = "value" | "accessor" | "getter" | "toJSON";
export declare const POLLUTION_MODES: readonly PollutionMode[];
/** The tenancy fields of memory records, scope refs, identities and builder options. */
export declare const TENANCY_FIELDS: readonly string[];
/** Option fields whose inherited value changes what a call does (limits, flags, authorization). */
export declare const OPTION_FIELDS: readonly string[];
export declare const DEFAULT_POLLUTION_FIELDS: readonly string[];
/** Connection, credential, partition and gate fields (phase A2); not in the default list. */
export declare const CONNECTION_AND_GATE_FIELDS: readonly string[];
/** The value a field is polluted with when the test names none: a valid value for the field, else `p-poll-<field>`. */
export declare function defaultPollutedValue(field: string): unknown;
export interface PollutionRead {
  readonly field: string;
  readonly mode: PollutionMode;
  /** `new Error().stack` at the read, with this module's frames removed. */
  readonly stack: string;
  /** The first frame outside this module: `<function> (<file>:<line>:<column>)`, or the bare location. */
  readonly site: string;
}
export interface PollutionWrite {
  readonly field: string;
  readonly value: unknown;
  readonly site: string;
}
export interface PollutionOptions {
  readonly mode: PollutionMode;
  /** The field names to pollute (for `toJSON`, the fields the callable toJSON leaves out). */
  readonly fields: readonly string[];
  /** `value`: make the property enumerable, as a JSON `__proto__` merge does (default false). */
  readonly enumerable?: boolean;
  /** `value`: install a traced accessor with data-property semantics, so `onRead` sees each read (P-POLL B2.5). */
  readonly traced?: boolean;
  /** Per-field polluted values; `defaultPollutedValue` for a field not named. */
  readonly values?: Readonly<Record<string, unknown>>;
  /** `accessor` and `getter`: called for each inherited read, with the reading site. */
  readonly onRead?: (read: PollutionRead) => void;
  /** `accessor`: called for each assignment the inherited setter swallows. */
  readonly onWrite?: (write: PollutionWrite) => void;
}
/** A description of Object.prototype's own properties, for `assertObjectPrototypeClean`. */
export declare function objectPrototypeSnapshot(): ReadonlyMap<string | symbol, string>;
/** Throws, naming each difference, when Object.prototype differs from `snapshot` (default: as this module found it). */
export declare function assertObjectPrototypeClean(snapshot?: ReadonlyMap<string | symbol, string>): void;
/** Object.prototype's own property descriptors, for `restoreObjectPrototype`. */
export declare function objectPrototypeDescriptors(): ReadonlyMap<string | symbol, PropertyDescriptor>;
/**
 * Puts Object.prototype back as `descriptors` recorded it (removes added properties, redefines changed ones), so a stray
 * pollution does not reach later tests. Returns the keys it could not restore.
 */
export declare function restoreObjectPrototype(descriptors: ReadonlyMap<string | symbol, PropertyDescriptor | undefined>): string[];
/** True while an installation made by this harness is in place. */
export declare function pollutionActive(): boolean;
/**
 * Pollutes Object.prototype for `options.fields` and returns the function that takes the pollution out again.
 * Restoring is idempotent. Restoring an installation also restores every installation made after it.
 */
export declare function installPollution(options: PollutionOptions): () => void;
/** Takes out every installation this harness made (a last-resort cleanup; tests restore their own). */
export declare function restoreAllPollution(): void;
/** Runs `run` with the pollution in place and restores it in `finally`, also when `run` throws or rejects. */
export declare function withPollution<T>(options: PollutionOptions, run: () => T | Promise<T>): Promise<T>;
/** `withPollution` for synchronous code. */
export declare function withPollutionSync<T>(options: PollutionOptions, run: () => T): T;
/** One case per (mode, field): for `it.each` over modes and fields. `toJSON` gets one case for all fields. */
export declare function pollutionCases(fields: readonly string[], modes?: readonly PollutionMode[]): {
  readonly mode: PollutionMode;
  readonly field: string;
  readonly name: string;
}[];
/**
 * Runs `run` under an `accessor` (default) or `getter` pollution of `fields` and returns every inherited read,
 * with its site. A read the code makes through Object.prototype shows up here even when it changes no result.
 */
export declare function traceInheritedReads<T>(fields: readonly string[], run: () => T | Promise<T>, options?: {
  readonly mode?: "accessor" | "getter";
  readonly values?: Readonly<Record<string, unknown>>;
}): Promise<{
  readonly result: T | undefined;
  readonly error: unknown;
  readonly reads: readonly PollutionRead[];
}>;
/** The reads whose first frame outside the harness is in a file ending with `fileSuffix` (and in `functionName`, if given). */
export declare function readsAt(reads: readonly PollutionRead[], fileSuffix: string, functionName?: string): PollutionRead[];
