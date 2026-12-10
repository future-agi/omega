// Object.prototype pollution, installed for one test and always taken out again (P-POLL).
//
// A read `options.orgId` asks Object.prototype whenever `options` has no own `orgId`, and an assignment
// `out[key] = value` into a plain object runs an inherited setter. A prototype-pollution bug elsewhere in a process
// (a JSON merge that writes `__proto__.orgId`, or code that defines an accessor there) therefore reaches every such
// read and write. This harness puts that pollution in place so a test can show what it changes:
//
// - `value`: a data property, which is all a JSON-sourced pollution can set (`Object.prototype.orgId = "acme"`). By
//   default it is non-enumerable; `enumerable: true` (the sweep's `value-enumerable` mode) makes it enumerable, writable
//   and configurable, exactly what a JSON `__proto__` merge creates, so `for...in` and merge-style copies also see it;
// - `accessor`: a getter and a setter; the getter answers with the value and the setter swallows every assignment,
//   so `out.orgId = x` on a plain object leaves no own `orgId` (a key or hash loses the field);
// - `getter`: a getter alone, so `out.orgId = x` on a plain object throws in strict code;
// - `toJSON`: a callable `Object.prototype.toJSON` that leaves the listed fields out of every plain object
//   `JSON.stringify` serialises, so a key built with `JSON.stringify(object)` loses them.
//
// Every install returns a restore function; `withPollution` runs a callback and restores in `finally`. Restores unwind
// in LIFO order: restoring an outer installation first also takes out every installation made after it, so
// Object.prototype is never left polluted, whatever order a test restores in. `assertObjectPrototypeClean` checks that
// against a snapshot taken when this module loads.
//
// Shared by @omega/memory and @omega/core tests (a package may not import another package's sources), like
// no-sign-in-guard.mjs. Types: pollution-harness.d.mts. The vitest setup that applies it around every test of a run is
// pollution-setup.mjs; the runner that re-runs named test files under each mode is scripts/pollution-sweep.mjs.

export const POLLUTION_MODES = Object.freeze(["value", "accessor", "getter", "toJSON"]);

/** The tenancy fields of memory records, scope refs, identities and builder options. */
export const TENANCY_FIELDS = Object.freeze([
  "orgId", "workspaceId", "ownerId", "agentId", "sessionId", "tenantId", "tenant", "userId", "societyId", "lineageId",
  "processId", "principal", "tenancy"
]);

/** Option fields whose inherited value changes what a call does (limits, flags, authorization). */
export const OPTION_FIELDS = Object.freeze([
  "scope", "allTenants", "allowOrgRehome", "actor", "token", "tenantTokens", "authorize", "dangerouslyAllowUnauthenticated",
  "maxEvents", "maxEventsPerKind", "maxAgeMs", "tierFloor", "includePromoted", "dryRun", "rules", "visibility"
]);

export const DEFAULT_POLLUTION_FIELDS = Object.freeze([...TENANCY_FIELDS, ...OPTION_FIELDS]);

/**
 * Connection, credential, partition and gate fields (P-POLL phase A2): not in the default list, because a getter-only
 * `status` or `url` makes every plain-object assignment of that name throw and would mask the tenancy fields. Name them
 * with the sweep's --fields. Their default values are valid and local: hosts and URLs point at 127.0.0.1 port 9, where
 * nothing listens, and no credential is real.
 */
export const CONNECTION_AND_GATE_FIELDS = Object.freeze([
  "binding", "provenance", "url", "endpoint", "host", "port", "region", "apiKey", "password", "username", "authToken",
  "authSource", "database", "keyPrefix", "namespace", "status", "trustTier", "independent", "inherited"
]);

const NUMERIC_FIELDS = new Set(["maxEvents", "maxEventsPerKind", "maxAgeMs"]);
const BOOLEAN_FIELDS = new Set(["allTenants", "allowOrgRehome", "includePromoted", "dryRun", "dangerouslyAllowUnauthenticated",
  "independent", "inherited"]);
/** Values that pass the libraries' own validation, so a value-mode run shows what the field does, not a refusal. */
const VALID_VALUES = Object.freeze({
  tierFloor: "durable",
  scope: "workspace",
  actor: Object.freeze({ agentId: "p-poll-actor" }),
  tenancy: Object.freeze({ workspaceId: "p-poll-workspaceId" }),
  tenantTokens: Object.freeze({ "p-poll-token": "p-poll-tenant" }),
  binding: Object.freeze({ scope: "workspace", workspaceId: "p-poll-workspaceId" }),
  provenance: Object.freeze({ sourceUri: "file:///p-poll/source.txt", channel: "upload", actor: "p-poll-actor" }),
  url: "http://127.0.0.1:9",
  endpoint: "http://127.0.0.1:9",
  host: "127.0.0.1",
  port: 9,
  status: "passed",
  trustTier: "strong"
});
const FORBIDDEN_FIELDS = new Set(["__proto__", "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
  "toLocaleString", "toString", "valueOf", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);
const HARNESS_FILE = /pollution-harness\.m?js/u;

/**
 * The value a field is polluted with when the test names none: a valid one (0 for limits, true for flags, a valid tier,
 * scope kind, actor or binding object, a local URL), else `p-poll-<field>`.
 */
export function defaultPollutedValue(field) {
  if (NUMERIC_FIELDS.has(field)) return 0;
  if (BOOLEAN_FIELDS.has(field)) return true;
  if (field === "authorize") return () => true;
  if (field === "rules") return {};
  if (Object.hasOwn(VALID_VALUES, field)) return VALID_VALUES[field];
  return `p-poll-${field}`;
}

const active = [];

const identities = new WeakMap();
let nextIdentity = 1;
/** A stable token for a function or object (so a replaced method with the same descriptor shape still differs). */
function identityOf(value) {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? `=${String(value)}` : "";
  if (!identities.has(value)) identities.set(value, nextIdentity++);
  return `#${identities.get(value)}`;
}

function describeProperty(key) {
  const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, key);
  if (descriptor === undefined) return "absent";
  return `${descriptor.get === undefined ? "" : `get${identityOf(descriptor.get)}`}${descriptor.set === undefined ? "" : `set${identityOf(descriptor.set)}`}`
    + `${"value" in descriptor ? `value:${typeof descriptor.value}${identityOf(descriptor.value)}` : ""}`
    + `:${descriptor.configurable === true ? "c" : ""}${descriptor.enumerable === true ? "e" : ""}${descriptor.writable === true ? "w" : ""}`;
}

/** A description of Object.prototype's own properties, for `assertObjectPrototypeClean`. */
export function objectPrototypeSnapshot() {
  return new Map(Reflect.ownKeys(Object.prototype).map((key) => [key, describeProperty(key)]));
}

/** Object.prototype's own property descriptors, for `restoreObjectPrototype`. */
export function objectPrototypeDescriptors() {
  return new Map(Reflect.ownKeys(Object.prototype).map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)]));
}

/**
 * Puts Object.prototype back as `descriptors` (from `objectPrototypeDescriptors`) recorded it: removes every property
 * added since and redefines every changed one. Contains a stray pollution (one a test made itself) so that later tests
 * are not blamed for it. Returns the keys it could not restore (non-configurable ones).
 */
export function restoreObjectPrototype(descriptors) {
  restoreAllPollution();
  const stuck = [];
  for (const key of Reflect.ownKeys(Object.prototype)) {
    if (descriptors.has(key)) continue;
    if (!Reflect.deleteProperty(Object.prototype, key)) stuck.push(String(key));
  }
  for (const [key, descriptor] of descriptors) {
    const now = Object.getOwnPropertyDescriptor(Object.prototype, key);
    if (now !== undefined && sameDescriptor(now, descriptor)) continue;
    try {
      Object.defineProperty(Object.prototype, key, descriptor);
    } catch {
      stuck.push(String(key));
    }
  }
  return stuck;
}

function sameDescriptor(a, b) {
  return a.get === b.get && a.set === b.set && a.value === b.value && a.writable === b.writable
    && a.enumerable === b.enumerable && a.configurable === b.configurable;
}

const LOAD_SNAPSHOT = objectPrototypeSnapshot();

/** Throws, naming each difference, when Object.prototype differs from `snapshot` (default: as this module found it). */
export function assertObjectPrototypeClean(snapshot = LOAD_SNAPSHOT) {
  const now = objectPrototypeSnapshot();
  const problems = [];
  for (const [key, description] of now) {
    const before = snapshot.get(key);
    if (before === undefined) problems.push(`added ${String(key)} (${description})`);
    else if (before !== description) problems.push(`changed ${String(key)} (${before} -> ${description})`);
  }
  for (const key of snapshot.keys()) if (!now.has(key)) problems.push(`removed ${String(key)}`);
  if (problems.length > 0) throw new Error(`Object.prototype is polluted: ${problems.join("; ")}`);
}

/** True while an installation made by this harness is in place. */
export function pollutionActive() {
  return active.length > 0;
}

let inCallSite = false;

/** The reading site. Re-entrant reads (stack formatting that itself reads a polluted name) are not recorded. */
function callSite() {
  if (inCallSite) return undefined;
  inCallSite = true;
  try {
    const lines = (new Error().stack ?? "").split("\n").slice(1).filter((line) => !HARNESS_FILE.test(line));
    const first = lines[0]?.trim().replace(/^at /u, "") ?? "<unknown>";
    return { stack: lines.join("\n"), site: first };
  } finally {
    inCallSite = false;
  }
}

function stripFields(value, fields) {
  if (value instanceof String || value instanceof Number || value instanceof Boolean) return value.valueOf();
  if (Array.isArray(value)) return value;
  const copy = Object.create(null);
  for (const key of Object.keys(value)) {
    if (!fields.has(key)) copy[key] = value[key];
  }
  return copy;
}

function restoreOne(installation) {
  if (installation.restored) return;
  installation.restored = true;
  for (const [field, descriptor] of installation.previous) {
    if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, field);
    else Object.defineProperty(Object.prototype, field, descriptor);
  }
}

function restoreFrom(installation) {
  const index = active.indexOf(installation);
  if (index < 0) return;
  for (let top = active.length - 1; top >= index; top -= 1) restoreOne(active[top]);
  active.length = index;
}

/**
 * Pollutes Object.prototype for `options.fields` and returns the function that takes the pollution out again.
 * Restoring is idempotent. Restoring an installation also restores every installation made after it.
 */
export function installPollution(options) {
  if (!POLLUTION_MODES.includes(options.mode)) throw new Error(`installPollution: unknown mode ${JSON.stringify(options.mode)}`);
  const fields = [...new Set(options.mode === "toJSON" ? ["toJSON"] : options.fields)];
  for (const field of fields) {
    if (typeof field !== "string" || field.length === 0 || FORBIDDEN_FIELDS.has(field)) {
      throw new Error(`installPollution: refusing to pollute ${JSON.stringify(field)}`);
    }
  }
  const previous = new Map();
  for (const field of fields) previous.set(field, Object.getOwnPropertyDescriptor(Object.prototype, field));
  const installation = { previous, restored: false };
  active.push(installation);
  try {
    if (options.mode === "toJSON") {
      const stripped = new Set(options.fields);
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true, enumerable: false, writable: true,
        value: function pollutedToJSON() { return stripFields(this, stripped); }
      });
    } else {
      for (const field of fields) {
        const value = Object.hasOwn(options.values ?? {}, field) ? options.values[field] : defaultPollutedValue(field);
        if (options.mode === "value" && options.traced === true) {
          // A traced data property (P-POLL B2.5): an enumerable accessor that answers as the data property does and records
          // each read. An assignment defines an own property on the receiver, as an inherited writable data property lets it;
          // on a frozen or non-extensible receiver that throws, as the assignment would in strict mode.
          const { onRead } = options;
          Object.defineProperty(Object.prototype, field, {
            configurable: true, enumerable: options.enumerable === true,
            get: function tracedValueGetter() {
              if (onRead !== undefined) {
                const site = callSite();
                if (site !== undefined) onRead({ field, mode: "value", ...site });
              }
              return value;
            },
            set: function tracedValueSetter(assigned) {
              Object.defineProperty(this, field, { configurable: true, enumerable: true, writable: true, value: assigned });
            }
          });
          continue;
        }
        if (options.mode === "value") {
          Object.defineProperty(Object.prototype, field, { configurable: true, enumerable: options.enumerable === true, writable: true, value });
          continue;
        }
        const { mode, onRead, onWrite } = options;
        const descriptor = {
          configurable: true, enumerable: false,
          get: function pollutedGetter() {
            if (onRead !== undefined) {
              const site = callSite();
              if (site !== undefined) onRead({ field, mode, ...site });
            }
            return value;
          }
        };
        if (mode === "accessor") {
          descriptor.set = function pollutedSetter(assigned) {
            if (onWrite !== undefined) onWrite({ field, value: assigned, site: callSite()?.site ?? "<re-entrant>" });
          };
        }
        Object.defineProperty(Object.prototype, field, descriptor);
      }
    }
  } catch (error) {
    restoreFrom(installation);
    throw error;
  }
  return () => restoreFrom(installation);
}

/** Takes out every installation this harness made (a last-resort cleanup; tests restore their own). */
export function restoreAllPollution() {
  if (active.length > 0) restoreFrom(active[0]);
}

/** Runs `run` with the pollution in place and restores it in `finally`, also when `run` throws or rejects. */
export async function withPollution(options, run) {
  const restore = installPollution(options);
  try {
    return await run();
  } finally {
    restore();
  }
}

/** `withPollution` for synchronous code. */
export function withPollutionSync(options, run) {
  const restore = installPollution(options);
  try {
    return run();
  } finally {
    restore();
  }
}

/** One case per (mode, field): for `it.each` over modes and fields. `toJSON` gets one case for all fields. */
export function pollutionCases(fields, modes = POLLUTION_MODES) {
  const cases = [];
  for (const mode of modes) {
    if (mode === "toJSON") cases.push({ mode, field: fields.join(","), name: `toJSON leaving out ${fields.join(", ")}` });
    else for (const field of fields) cases.push({ mode, field, name: `${mode} Object.prototype.${field}` });
  }
  return cases;
}

/**
 * Runs `run` under an `accessor` (default) or `getter` pollution of `fields` and returns every inherited read, with
 * its site. A read the code makes through Object.prototype shows up here even when it changes no result.
 */
export async function traceInheritedReads(fields, run, options = {}) {
  const reads = [];
  let result;
  let error;
  const restore = installPollution({
    mode: options.mode ?? "accessor", fields, ...(options.values === undefined ? {} : { values: options.values }),
    onRead: (read) => { reads.push(read); }
  });
  try {
    result = await run();
  } catch (caught) {
    error = caught;
  } finally {
    restore();
  }
  return { result, error, reads };
}

/** The reads whose first frame outside the harness is in a file ending with `fileSuffix` (and in `functionName`, if given). */
export function readsAt(reads, fileSuffix, functionName) {
  return reads.filter((read) => {
    const match = /^(?:(.*?) \()?(.*?):\d+:\d+\)?$/u.exec(read.site);
    const file = (match?.[2] ?? read.site).replace(/^file:\/\//u, "").replace(/\?.*$/u, "");
    if (!file.endsWith(fileSuffix)) return false;
    if (functionName === undefined) return true;
    const fn = match?.[1] ?? "";
    return fn === functionName || fn.endsWith(`.${functionName}`) || fn.startsWith(`${functionName} `);
  });
}
