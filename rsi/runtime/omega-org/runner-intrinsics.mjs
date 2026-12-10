// runner-intrinsics - the RSI runner freezes the JavaScript intrinsic prototypes BEFORE any editable module is
// evaluated (C3b step 2a follow-up, ruling 52).
//
// WHY. omega-org.mjs loads editable modules (society-genome-runtime.mjs and the editable rsi/components modules, directly
// or through trusted modules). Code in one of them used to be able to redefine a built-in at import time, for example
// String.prototype.slice, and every later caller in the process (the grading client's reply parser among them) would
// run the replacement. Once the prototypes are frozen, such an assignment throws a TypeError in strict code (every ES
// module is strict) and changes nothing.
//
// ORDER. Evaluating this module IS the freeze. omega-org.mjs imports it third, right after grading-client.mjs and
// task-reference.mjs (they import only node: built-ins and capture what they use), and before every other import. ES
// modules are evaluated in import order, depth first, so every module evaluated after this one, static or dynamic,
// trusted or editable, runs on frozen prototypes. The entry's own editable dependencies are dynamic imports placed after
// the static imports (scripts/check-rsi-grading-isolation.test.mjs checks both).
//
// WHAT. The same freeze as P-POLL ruling 51 layer 1 (@omega/core hardenIntrinsics, packages/core/src/harden-intrinsics.ts
// on fix/omega-harden-intrinsics-20261022, 072bc4d83). That branch is not on this base, so this file is a local port of
// its logic, kept line for line: the prototypes of Object, Function, Array, String, Number, BigInt, Boolean, Symbol,
// RegExp, Date, Map, Set, WeakMap, WeakSet and Promise, every native error prototype, the iterator, iterator-helper and
// generator prototypes, and the async and generator function prototypes. The properties ordinary code overrides by
// assignment (every data property of Object.prototype; constructor, toString and bind of Function.prototype;
// constructor, name, message and toString of the error prototypes) first become accessors, so `this.name = "X"` in an
// Error subclass still works (the override mistake). Constructors, their static methods (JSON.parse, Object.assign) and
// global bindings (globalThis.JSON) are NOT frozen, as in ruling 51; the promote gate's own grading
// (rsi/runtime/gate-grading.mjs) is what makes a counted grade independent of this process.
// When that branch lands, its hardenRsiEntryPoint call later in omega-org.mjs finds every prototype already frozen
// (alreadyFrozen) and freezes nothing more.
//
// OPT-OUT. OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips the freeze and prints a warning at every start (ruling 51's variable and
// meaning), for an operator whose dependency needs it. Any other value except empty or 0 is reported and the freeze
// happens. In a lane the promote gate starts (OMEGA_GATE_LANE=1, set by canaryGradingEnv for the smoke canary and both
// fitness-canary lanes) the opt-out is REFUSED: evaluating this module throws
// OmegaIntrinsicMutationRefused, so the runner exits before any other module is evaluated and the canary fails.
// Imports nothing.

const freeze = Object.freeze;
const isFrozen = Object.isFrozen;
const getPrototypeOf = Object.getPrototypeOf;
const hasOwn = Object.hasOwn;
const ownKeys = Reflect.ownKeys;
const defineProperty = Reflect.defineProperty;
const getOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;

export const RUNNER_INTRINSICS_PROTOCOL = "omega-runner-intrinsics/v1";
export const OMEGA_ALLOW_INTRINSIC_MUTATION_ENV = "OMEGA_ALLOW_INTRINSIC_MUTATION";
export const OMEGA_GATE_LANE_ENV = "OMEGA_GATE_LANE";
export const INTRINSIC_MUTATION_REFUSED = "OmegaIntrinsicMutationRefused";
const ERROR_OVERRIDES = ["constructor", "name", "message", "toString"];
const FUNCTION_OVERRIDES = ["constructor", "toString", "bind"];

function isObjectLike(value) {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function errorPrototypes() {
  const constructors = [
    ["Error", Error], ["EvalError", EvalError], ["RangeError", RangeError], ["ReferenceError", ReferenceError],
    ["SyntaxError", SyntaxError], ["TypeError", TypeError], ["URIError", URIError], ["AggregateError", globalThis.AggregateError],
  ];
  return constructors.filter(([, value]) => typeof value === "function").map(([name, value]) => [name + ".prototype", value.prototype]);
}

function iteratorHelperPrototypes() {
  const found = {};
  const values = [][Symbol.iterator]();
  if (typeof values.map === "function") found.helper = getPrototypeOf(values.map((value) => value));
  const IteratorConstructor = globalThis.Iterator;
  if (IteratorConstructor && typeof IteratorConstructor.from === "function") {
    found.wrapper = getPrototypeOf(IteratorConstructor.from({ next: () => ({ done: true, value: undefined }) }));
  }
  return found;
}

function intrinsicPrototypes() {
  const list = [];
  const add = (name, value) => { if (isObjectLike(value) && !list.some((entry) => entry.value === value)) list.push({ name, value }); };
  add("Object.prototype", Object.prototype);
  add("Function.prototype", Function.prototype);
  add("Array.prototype", Array.prototype);
  add("String.prototype", String.prototype);
  add("Number.prototype", Number.prototype);
  add("BigInt.prototype", BigInt.prototype);
  add("Boolean.prototype", Boolean.prototype);
  add("Symbol.prototype", Symbol.prototype);
  add("RegExp.prototype", RegExp.prototype);
  add("Date.prototype", Date.prototype);
  add("Map.prototype", Map.prototype);
  add("Set.prototype", Set.prototype);
  add("WeakMap.prototype", WeakMap.prototype);
  add("WeakSet.prototype", WeakSet.prototype);
  add("Promise.prototype", Promise.prototype);
  for (const [name, value] of errorPrototypes()) add(name, value);
  const arrayIterator = getPrototypeOf([][Symbol.iterator]());
  add("%IteratorPrototype%", getPrototypeOf(arrayIterator));
  add("%ArrayIteratorPrototype%", arrayIterator);
  add("%MapIteratorPrototype%", getPrototypeOf(new Map()[Symbol.iterator]()));
  add("%SetIteratorPrototype%", getPrototypeOf(new Set()[Symbol.iterator]()));
  add("%StringIteratorPrototype%", getPrototypeOf(""[Symbol.iterator]()));
  add("%RegExpStringIteratorPrototype%", getPrototypeOf(/(?:)/gu[Symbol.matchAll]("")));
  const helpers = iteratorHelperPrototypes();
  if (helpers.helper !== undefined) add("%IteratorHelperPrototype%", helpers.helper);
  if (helpers.wrapper !== undefined) add("%WrapForValidIteratorPrototype%", helpers.wrapper);
  const generatorFunction = function* generator() {};
  const asyncGeneratorFunction = async function* asyncGenerator() {};
  const asyncFunction = async function asyncFunction() {};
  const generatorPrototype = getPrototypeOf(generatorFunction.prototype);
  const asyncGeneratorPrototype = getPrototypeOf(asyncGeneratorFunction.prototype);
  add("%GeneratorPrototype%", generatorPrototype);
  add("%AsyncGeneratorPrototype%", asyncGeneratorPrototype);
  add("%AsyncIteratorPrototype%", getPrototypeOf(asyncGeneratorPrototype));
  add("%GeneratorFunction.prototype%", getPrototypeOf(generatorFunction));
  add("%AsyncGeneratorFunction.prototype%", getPrototypeOf(asyncGeneratorFunction));
  add("%AsyncFunction.prototype%", getPrototypeOf(asyncFunction));
  return list;
}

function overridableKeys(name, prototype) {
  if (prototype === Object.prototype) return ownKeys(prototype).filter((key) => typeof key === "string");
  if (prototype === Function.prototype) return FUNCTION_OVERRIDES;
  if (name.endsWith("Error.prototype")) return ERROR_OVERRIDES;
  return [];
}

// prototype[key], a writable configurable data property, becomes an accessor: a read returns the original, an assignment
// on a derived object defines an own data property there, an assignment on the prototype itself throws.
function makeOverridable(prototype, prototypeName, key) {
  const descriptor = getOwnPropertyDescriptor(prototype, key);
  if (descriptor === undefined || !hasOwn(descriptor, "value") || descriptor.writable !== true || descriptor.configurable !== true) return false;
  const original = descriptor.value;
  const get = function intrinsicValue() { return original; };
  const set = function overrideOnDerivedObject(value) {
    if (this === prototype) throw new TypeError("Cannot assign to read only property '" + String(key) + "' of " + prototypeName + " (it is frozen)");
    if (!isObjectLike(this)) throw new TypeError("Cannot create property '" + String(key) + "' on " + typeof this);
    const own = getOwnPropertyDescriptor(this, key);
    if (own !== undefined) {
      if (!hasOwn(own, "value") || own.writable !== true || !defineProperty(this, key, { value })) {
        throw new TypeError("Cannot assign to read only property '" + String(key) + "' of object");
      }
      return;
    }
    if (!defineProperty(this, key, { value, writable: true, enumerable: true, configurable: true })) {
      throw new TypeError("Cannot add property " + String(key) + ", object is not extensible");
    }
  };
  freeze(get);
  freeze(set);
  if (!defineProperty(prototype, key, { get, set, enumerable: descriptor.enumerable === true, configurable: true })) {
    throw new TypeError("hardenIntrinsics: could not make " + prototypeName + "." + String(key) + " overridable");
  }
  return true;
}

/** Freezes the intrinsic prototypes of this realm. Idempotent. Returns { frozen, alreadyFrozen, overridable } (names). */
export function hardenIntrinsics() {
  const frozen = [];
  const alreadyFrozen = [];
  const overridable = [];
  const toFreeze = [];
  for (const entry of intrinsicPrototypes()) {
    if (isFrozen(entry.value)) alreadyFrozen.push(entry.name);
    else toFreeze.push(entry);
  }
  for (const entry of toFreeze) {
    for (const key of overridableKeys(entry.name, entry.value)) {
      if (makeOverridable(entry.value, entry.name, key)) overridable.push(entry.name + "." + String(key));
    }
  }
  for (const entry of toFreeze) {
    freeze(entry.value);
    frozen.push(entry.name);
  }
  return { frozen, alreadyFrozen, overridable };
}

/** The warning an opted-out runner prints at every start. */
export function intrinsicMutationOptOutWarning(entry) {
  return [
    entry + ": WARNING: " + OMEGA_ALLOW_INTRINSIC_MUTATION_ENV + "=1 is set, so " + entry + " did NOT freeze the JavaScript built-in prototypes"
      + " (Object.prototype, Array.prototype, String.prototype and the others) before loading its editable modules.",
    entry + ": Code in any module this process loads can now replace a built-in method that every other module, the grading client included,"
      + " calls. The promote gate does not count this process's grades (it grades the recorded answers itself), but the run is unhardened.",
    entry + ": Unset " + OMEGA_ALLOW_INTRINSIC_MUTATION_ENV + " unless a dependency that changes a built-in prototype after start-up needs it.",
    "",
  ].join("\n");
}

/**
 * The runner's start-up step: freeze, or (OMEGA_ALLOW_INTRINSIC_MUTATION=1) skip with a warning on stderr. In a promote-gate
 * lane (OMEGA_GATE_LANE=1) the opt-out throws OmegaIntrinsicMutationRefused instead of skipping the freeze.
 * Returns { protocol, entry, hardened, report | reason }.
 */
export function hardenRunnerProcess({ entry = "omega-org", env = process.env, writeWarning = (text) => process.stderr.write(text) } = {}) {
  const raw = env ? env[OMEGA_ALLOW_INTRINSIC_MUTATION_ENV] : undefined;
  const value = String(raw == null ? "" : raw).trim();
  if (value === "1" && String(env[OMEGA_GATE_LANE_ENV] == null ? "" : env[OMEGA_GATE_LANE_ENV]).trim() === "1") {
    const error = new Error(entry + ": " + OMEGA_ALLOW_INTRINSIC_MUTATION_ENV + "=1 is refused in a promote-gate lane (" + OMEGA_GATE_LANE_ENV
      + "=1): candidate code in a canary always runs on frozen built-in prototypes. Unset " + OMEGA_ALLOW_INTRINSIC_MUTATION_ENV + " for promotion.");
    error.name = INTRINSIC_MUTATION_REFUSED;
    throw error;
  }
  if (value === "1") {
    writeWarning(intrinsicMutationOptOutWarning(entry));
    return { protocol: RUNNER_INTRINSICS_PROTOCOL, entry, hardened: false, reason: "opted-out" };
  }
  if (value !== "" && value !== "0") {
    writeWarning(entry + ": " + OMEGA_ALLOW_INTRINSIC_MUTATION_ENV + "=" + JSON.stringify(raw) + " is not 1, so the built-in prototypes are frozen"
      + " as usual. Set it to 1 to turn the freeze off.\n");
  }
  return { protocol: RUNNER_INTRINSICS_PROTOCOL, entry, hardened: true, report: hardenIntrinsics() };
}

// Evaluating this module freezes this process (see ORDER above).
export const RUNNER_INTRINSICS = hardenRunnerProcess({ entry: "omega-org" });
