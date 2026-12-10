/**
 * The orchestration-script engine: a deterministic, capability-free `node:vm` realm and the session that drives it.
 *
 * The realm is created like core's forged contexts (DONT_CONTEXTIFY, code generation from strings and WebAssembly
 * off, microtasks run after each evaluation). A prelude runs before the script: it replaces Date and Math.random
 * with functions that throw, removes Intl, WeakRef, FinalizationRegistry, Atomics, WebAssembly, ArrayBuffer,
 * SharedArrayBuffer, DataView and the typed arrays, locks Error.prepareStackTrace, defines the script API (agent,
 * parallel, pipeline, log, console, args) as non-writable globals, and deep-freezes every intrinsic it can reach and
 * globalThis.
 *
 * Host operations send only strings through fixed-template Scripts. The realm's state is a pure function of the
 * ordered outcomes delivered to it, one per evaluation. Every evaluation runs under a timeout that also covers
 * its microtasks. The engine reads the terminal rejection separately for native error identification; it does not
 * invoke any of its properties or methods.
 *
 * The same session source runs in this process (the inline host, for tests) and in the child process (the
 * default host); see orchestration-script-host.ts. vm is not a security boundary by itself.
 */
import { randomBytes } from "node:crypto";
import { types as utilTypes } from "node:util";
import vm from "node:vm";
import type { JsonValue } from "@omega/core";
import { ORCHESTRATION_IPC_MAX_LINE_CHARS, ORCHESTRATION_IPC_PAGE_CHARS, ORCHESTRATION_IPC_TO_CHILD_CAPS } from "./orchestration-script-ipc.js";
import { ORCHESTRATION_SCRIPT_BOUNDS, ORCHESTRATION_SCRIPT_MAXIMA, orchestrationCapMessage, type OrchestrationScriptLimits } from "./orchestration-script-limits.js";
import { ORCHESTRATION_NETWORK_REFUSAL_SOURCE } from "./orchestration-script-network.js";
import { ORCHESTRATION_PHASE_HISTORY_LINES, ORCHESTRATION_PHASE_LINE_CHARS, ORCHESTRATION_PHASE_MARKER } from "./orchestration-script-phase.js";
import { ORCHESTRATION_NETWORK_MODULES } from "./orchestration-script-scan.js";

export interface OrchestrationAgentRequest {
  readonly i: number;
  readonly agent: string;
  readonly prompt: string;
  readonly key?: string;
  readonly label?: string;
  readonly occ: number;
}

export type OrchestrationEngineFailure =
  | "script_error" | "script_syntax_error" | "step_timeout" | "result_not_json" | "result_too_large" | "engine_error" | "network_disabled";

export interface OrchestrationEngineState {
  readonly status: "running" | "done" | "failed";
  /** Requests issued since the previous state. */
  readonly requests: readonly OrchestrationAgentRequest[];
  /** Ordinary log lines and phase markers written since the previous state. */
  readonly logs: readonly string[];
  readonly result?: JsonValue;
  readonly error?: { readonly name: string; readonly message: string };
  readonly reason?: OrchestrationEngineFailure;
}

export type OrchestrationEngineOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: string };

export interface OrchestrationEngineInput {
  readonly script: string;
  readonly args: JsonValue;
  readonly limits: OrchestrationScriptLimits;
  readonly roster: readonly { readonly id: string; readonly allowed: boolean }[];
}

/** What the realm says about itself after the prelude ran; a host requires exactly these values. */
export interface OrchestrationRealmReport {
  readonly codegen: boolean;
  readonly wasm: boolean;
  readonly clock: boolean;
  readonly random: boolean;
  readonly intl: boolean;
  readonly weakref: boolean;
  readonly frozen: boolean;
  readonly stackTrace: string;
}

export const ORCHESTRATION_EXPECTED_REALM_REPORT: OrchestrationRealmReport = Object.freeze({
  codegen: false, wasm: false, clock: false, random: false, intl: false, weakref: false, frozen: true, stackTrace: "locked"
});

export const ORCHESTRATION_ENGINE_PROTOCOL = "omega-orchestration-engine/v0";

/** The plain input the session factory takes (the same in this process and in the child). */
export interface OrchestrationEngineSessionInput {
  readonly script: string;
  readonly argsText: string;
  readonly maxAgents: number;
  readonly maxItems: number;
  readonly stepTimeoutMs: number;
  readonly capMessages: { readonly maxAgents: string; readonly maxItems: string };
  readonly roster: readonly { readonly id: string; readonly allowed: boolean }[];
}

export function orchestrationEngineSessionInput(input: OrchestrationEngineInput): OrchestrationEngineSessionInput {
  return {
    script: input.script,
    argsText: JSON.stringify(input.args ?? null),
    maxAgents: input.limits.maxAgents,
    maxItems: input.limits.maxItems,
    stepTimeoutMs: input.limits.stepTimeoutMs,
    capMessages: { maxAgents: orchestrationCapMessage("maxAgents", input.limits), maxItems: orchestrationCapMessage("maxItems", input.limits) },
    roster: input.roster.map((entry) => ({ id: entry.id, allowed: entry.allowed }))
  };
}

const B = ORCHESTRATION_SCRIPT_BOUNDS;

/**
 * The realm prelude: a function expression called with the session token and the config JSON text. Its value is
 * the realm report as JSON text. Everything it creates lives in the realm.
 */
export const ORCHESTRATION_REALM_PRELUDE_SOURCE = `(function (TOKEN, CONFIG_TEXT) {
  "use strict";
  const g = globalThis;
  const O = Object, P = Promise, J = JSON, R = Reflect, S = String;
  const defineProperty = O.defineProperty, freeze = O.freeze, isFrozen = O.isFrozen, getPrototypeOf = O.getPrototypeOf;
  const getOwnPropertyDescriptor = O.getOwnPropertyDescriptor, ownKeys = R.ownKeys, apply = R.apply;
  const parse = J.parse, stringify = J.stringify, isArray = Array.isArray;
  const promiseThen = P.prototype.then, promiseResolve = P.resolve, promiseReject = P.reject;
  const mapGet = Map.prototype.get, mapSet = Map.prototype.set, mapHas = Map.prototype.has, mapDelete = Map.prototype.delete;
  const arrayPush = Array.prototype.push, arraySlice = Array.prototype.slice, arrayJoin = Array.prototype.join;
  const stringSlice = String.prototype.slice, startsWith = String.prototype.startsWith;
  const TypedArray = getPrototypeOf(Uint8Array), Bytes = Uint8Array;
  const config = parse(CONFIG_TEXT);
  const MAX_AGENTS = config.maxAgents, MAX_ITEMS = config.maxItems;
  const PROMPT_CHARS = ${B.promptBytes}, KEY_CHARS = ${B.keyChars}, LABEL_CHARS = ${B.labelChars};
  const LOG_LINES = ${B.logLines}, LOG_LINE_CHARS = ${B.logLineChars}, FINAL_CHARS = ${B.finalValueBytes};
  const PHASE_MARKER = ${JSON.stringify(ORCHESTRATION_PHASE_MARKER)}, PHASE_LINE_CHARS = ${ORCHESTRATION_PHASE_LINE_CHARS};
  const PHASE_HISTORY_LINES = ${ORCHESTRATION_PHASE_HISTORY_LINES};
  const constant = (target, name, value) => defineProperty(target, name, { value, writable: false, enumerable: false, configurable: false });

  class OrchestrationSandboxError extends Error {}
  class OrchestrationAgentError extends Error {}
  class OrchestrationCapError extends Error {
    constructor(cap, message) { super(message); constant(this, "cap", cap); }
  }
  constant(OrchestrationSandboxError.prototype, "name", "OrchestrationSandboxError");
  constant(OrchestrationAgentError.prototype, "name", "OrchestrationAgentError");
  constant(OrchestrationCapError.prototype, "name", "OrchestrationCapError");

  let codegen = true;
  try { new Function(""); } catch (error) { codegen = !(error instanceof EvalError); }
  let wasm = true;
  try { new WebAssembly.Module(new Bytes([0, 97, 115, 109, 1, 0, 0, 0])); } catch { wasm = false; }

  const refuse = (what) => function () { throw new OrchestrationSandboxError(what + " is not available"); };
  const clock = refuse("clock");
  for (const name of ["now", "parse", "UTC"]) constant(clock, name, refuse("clock"));
  constant(g, "Date", clock);
  constant(Math, "random", refuse("randomness"));
  for (const name of ["Intl", "WeakRef", "FinalizationRegistry", "SharedArrayBuffer", "Atomics", "WebAssembly", "ArrayBuffer", "DataView",
    "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float16Array", "Float32Array",
    "Float64Array", "BigInt64Array", "BigUint64Array"]) delete g[name];
  delete Error.captureStackTrace;
  constant(Error, "prepareStackTrace", undefined);
  constant(Error, "stackTraceLimit", 10);
  delete O.prototype.__proto__;

  const allowed = new Map();
  for (const entry of config.roster) apply(mapSet, allowed, [entry.id, entry.allowed === true]);
  const requests = [], logs = [], phaseMarkers = [], table = new Map(), occurrences = new Map();
  let readRequests = 0, readLogs = 0, issued = 0;
  let status = "running", resultText, failure, rejection, reason, started = false;

  const describe = (error) => {
    try {
      if (error !== null && (typeof error === "object" || typeof error === "function")) {
        const name = error.name, message = error.message;
        return { name: typeof name === "string" ? apply(stringSlice, name, [0, 200]) : "Error", message: typeof message === "string" ? apply(stringSlice, message, [0, 2000]) : apply(stringSlice, S(error), [0, 2000]) };
      }
      return { name: "Error", message: apply(stringSlice, S(error), [0, 2000]) };
    } catch {
      return { name: "Error", message: "the script threw a value that could not be read" };
    }
  };
  const plain = (key, value) => {
    const kind = typeof value;
    if (kind === "function" || kind === "symbol" || kind === "bigint") throw new TypeError("it holds a " + kind);
    return value;
  };
  const finish = (value) => {
    if (status !== "running") return;
    let text;
    try { text = value === undefined ? "null" : stringify(value, plain); } catch (error) {
      status = "failed"; reason = "result_not_json"; failure = { name: "TypeError", message: "the script's result is not JSON: " + describe(error).message }; return;
    }
    if (typeof text !== "string") text = "null";
    if (text.length > FINAL_CHARS) { status = "failed"; reason = "result_too_large"; failure = { name: "RangeError", message: "the script's result is over " + FINAL_CHARS + " characters" }; return; }
    status = "done"; resultText = text;
  };
  const fail = (error) => {
    if (status !== "running") return;
    status = "failed"; reason = "script_error"; rejection = error; failure = describe(error);
  };

  const agent = function agent(prompt, options) {
    try {
      if (typeof prompt !== "string" || prompt.length === 0) throw new TypeError("agent(prompt) needs a non-empty string prompt");
      if (prompt.length > PROMPT_CHARS) throw new RangeError("an agent prompt is limited to " + PROMPT_CHARS + " characters");
      let agentId = "researcher", label, key;
      if (options !== undefined && options !== null) {
        if (typeof options !== "object") throw new TypeError("agent(prompt, options) needs an options object");
        const a = options.agent, l = options.label, k = options.key;
        if (a !== undefined) { if (typeof a !== "string" || a.length === 0) throw new TypeError("options.agent must be an agent id"); agentId = a; }
        if (l !== undefined) { if (typeof l !== "string") throw new TypeError("options.label must be a string"); label = apply(stringSlice, l, [0, LABEL_CHARS]); }
        if (k !== undefined) { if (typeof k !== "string" || k.length > KEY_CHARS) throw new TypeError("options.key must be a string of at most " + KEY_CHARS + " characters"); key = k; }
      }
      if (apply(mapGet, allowed, [agentId]) !== true) throw new OrchestrationAgentError("agent_not_allowed:" + agentId);
      if (issued >= MAX_AGENTS) throw new OrchestrationCapError("maxAgents", config.capMessages.maxAgents);
      issued += 1;
      const identity = stringify([agentId, prompt, key === undefined ? null : key]);
      const occ = apply(mapHas, occurrences, [identity]) ? apply(mapGet, occurrences, [identity]) : 0;
      apply(mapSet, occurrences, [identity, occ + 1]);
      const i = requests.length;
      const request = { i, agent: agentId, prompt, occ };
      if (key !== undefined) request.key = key;
      if (label !== undefined) request.label = label;
      apply(arrayPush, requests, [request]);
      return new P((resolve, reject) => { apply(mapSet, table, [i, { resolve, reject }]); });
    } catch (error) {
      return apply(promiseReject, P, [error]);
    }
  };

  const takeItems = (items, name) => {
    if (!isArray(items)) throw new TypeError(name + "(items, ...) needs an array");
    const length = items.length;
    if (typeof length !== "number" || !(length >= 0) || length % 1 !== 0) throw new TypeError(name + "(items, ...) needs an array");
    if (length > MAX_ITEMS) throw new OrchestrationCapError("maxItems", config.capMessages.maxItems);
    const copy = [];
    for (let k = 0; k < length; k += 1) apply(arrayPush, copy, [items[k]]);
    return copy;
  };
  const toPromise = (run) => { try { return apply(promiseResolve, P, [run()]); } catch (error) { return apply(promiseReject, P, [error]); } };
  const settleAll = (promises) => new P((resolve, reject) => {
    const n = promises.length, values = [], failed = [];
    let remaining = n;
    if (n === 0) { resolve(values); return; }
    const done = () => {
      remaining -= 1;
      if (remaining !== 0) return;
      for (let k = 0; k < n; k += 1) if (failed[k] !== undefined) { reject(failed[k].error); return; }
      resolve(values);
    };
    for (let k = 0; k < n; k += 1) {
      apply(promiseThen, promises[k], [(value) => { values[k] = value; done(); }, (error) => { failed[k] = { error }; done(); }]);
    }
  });
  const parallel = function parallel(items, fn) {
    const list = takeItems(items, "parallel");
    const promises = [];
    for (let k = 0; k < list.length; k += 1) {
      const item = list[k];
      apply(arrayPush, promises, [toPromise(() => typeof fn === "function" ? fn(item, k) : typeof item === "function" ? item() : item)]);
    }
    return settleAll(promises);
  };
  const pipeline = function pipeline(items, ...stages) {
    const list = takeItems(items, "pipeline");
    for (let s = 0; s < stages.length; s += 1) if (typeof stages[s] !== "function") throw new TypeError("pipeline(items, ...stages) needs functions as stages");
    const promises = [];
    for (let k = 0; k < list.length; k += 1) {
      let chain = apply(promiseResolve, P, [list[k]]);
      for (let s = 0; s < stages.length; s += 1) {
        const stage = stages[s];
        chain = apply(promiseThen, chain, [(value) => stage(value, k)]);
      }
      apply(arrayPush, promises, [chain]);
    }
    return settleAll(promises);
  };
  const render = (value) => {
    if (typeof value === "string") return value;
    try { const text = stringify(value); if (typeof text === "string") return text; } catch {}
    try { return S(value); } catch { return "[unprintable]"; }
  };
  const addLogLine = (line) => {
    if (apply(startsWith, line, [PHASE_MARKER])) {
      const marker = apply(stringSlice, line, [0, PHASE_LINE_CHARS]);
      if (phaseMarkers[phaseMarkers.length - 1] === marker) return;
      const slot = phaseMarkers.length < PHASE_HISTORY_LINES ? phaseMarkers.length : PHASE_HISTORY_LINES - 1;
      phaseMarkers[slot] = marker;
    } else if (logs.length < LOG_LINES) {
      apply(arrayPush, logs, [apply(stringSlice, line, [0, LOG_LINE_CHARS])]);
    }
  };
  const log = function log(...values) {
    // phase() sends one string. Even after ordinary logs fill, accept it without rendering other values.
    if (values.length === 1 && typeof values[0] === "string") return addLogLine(values[0]);
    if (logs.length >= LOG_LINES) return;
    const parts = [];
    for (let k = 0; k < values.length; k += 1) apply(arrayPush, parts, [render(values[k])]);
    addLogLine(apply(arrayJoin, parts, [" "]));
  };
  const consoleObject = { log, info: log, warn: log, error: log, debug: log };

  const bridge = function (token, op, value) {
    if (token !== TOKEN) throw new TypeError("not available");
    if (op === "start") {
      if (started) return "started";
      started = true;
      apply(promiseThen, apply(promiseResolve, P, [value]), [finish, fail]);
      return "ok";
    }
    if (op === "deliver") {
      let message;
      try { message = parse(value); } catch { return "bad"; }
      const entry = apply(mapGet, table, [message.i]);
      if (entry === undefined) return "unknown";
      apply(mapDelete, table, [message.i]);
      if (message.ok === true) entry.resolve(S(message.text));
      else entry.reject(new OrchestrationAgentError(S(message.error)));
      return "ok";
    }
    if (op === "rejection") return rejection;
    if (op === "read") {
      const fresh = apply(arraySlice, requests, [readRequests]);
      const lines = apply(arraySlice, logs, [readLogs]);
      for (let k = 0; k < phaseMarkers.length; k += 1) apply(arrayPush, lines, [phaseMarkers[k]]);
      phaseMarkers.length = 0;
      readRequests = requests.length;
      readLogs = logs.length;
      let text = '{"status":' + stringify(status) + ',"requests":' + stringify(fresh) + ',"logs":' + stringify(lines);
      if (status === "done") text += ',"result":' + resultText;
      if (status === "failed") text += ',"error":' + stringify(failure) + ',"reason":' + stringify(reason);
      return text + "}";
    }
    return "";
  };

  const argsValue = parse(config.argsText);
  constant(g, "agent", agent);
  constant(g, "parallel", parallel);
  constant(g, "pipeline", pipeline);
  constant(g, "log", log);
  constant(g, "console", consoleObject);
  constant(g, "args", argsValue);
  constant(g, "OrchestrationSandboxError", OrchestrationSandboxError);
  constant(g, "OrchestrationAgentError", OrchestrationAgentError);
  constant(g, "OrchestrationCapError", OrchestrationCapError);
  constant(g, "__omegaBridge", bridge);

  const hidden = [
    getPrototypeOf(function* () {}), getPrototypeOf(async function () {}), getPrototypeOf(async function* () {}),
    getPrototypeOf((function* () {})()), getPrototypeOf((async function* () {})()),
    getPrototypeOf([][Symbol.iterator]()), getPrototypeOf(new Map()[Symbol.iterator]()), getPrototypeOf(new Set()[Symbol.iterator]()),
    getPrototypeOf(""[Symbol.iterator]()), getPrototypeOf(/x/[Symbol.matchAll]("")), TypedArray, Bytes
  ];
  const seen = new Set();
  const pending = [g, ...hidden];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || (typeof value !== "object" && typeof value !== "function") || seen.has(value)) continue;
    seen.add(value);
    for (const name of ownKeys(value)) {
      const descriptor = getOwnPropertyDescriptor(value, name);
      if (descriptor === undefined) continue;
      if ("value" in descriptor) pending.push(descriptor.value);
      if (descriptor.get !== undefined) pending.push(descriptor.get);
      if (descriptor.set !== undefined) pending.push(descriptor.set);
    }
    pending.push(getPrototypeOf(value));
    freeze(value);
  }

  let clockOff = false, randomOff = false;
  try { g.Date.now(); } catch (error) { clockOff = error instanceof OrchestrationSandboxError; }
  try { Math.random(); } catch (error) { randomOff = error instanceof OrchestrationSandboxError; }
  const locked = getOwnPropertyDescriptor(Error, "prepareStackTrace");
  return stringify({
    codegen, wasm, clock: !clockOff, random: !randomOff,
    intl: typeof g.Intl !== "undefined",
    weakref: typeof g.WeakRef !== "undefined" || typeof g.FinalizationRegistry !== "undefined",
    frozen: isFrozen(g) && isFrozen(O.prototype) && isFrozen(P.prototype) && isFrozen(Function.prototype) && isFrozen(Error),
    stackTrace: locked !== undefined && locked.value === undefined && locked.writable === false && locked.configurable === false && Error.captureStackTrace === undefined ? "locked" : "open"
  });
})`;

/**
 * The session factory, run in this process or in the child. A session's start/deliver/drain run one evaluation
 * each; read returns the realm state as JSON text.
 */
export const ORCHESTRATION_ENGINE_FACTORY_SOURCE = `(function (vm, newToken, isProxy, isNativeError) {
  "use strict";
  const PRELUDE = ${JSON.stringify(ORCHESTRATION_REALM_PRELUDE_SOURCE)};
  const OPTIONS = { name: "omega orchestration script", codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" };
  const networkRefusal = ${ORCHESTRATION_NETWORK_REFUSAL_SOURCE};
  const IMPORT_DISABLED = "import is not available in orchestration scripts";
  const NETWORK_MODULES = new Set(${JSON.stringify(ORCHESTRATION_NETWORK_MODULES)});
  const MISSING_NETWORK_NAMES = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "navigator", "require"]
    .map((name) => name + " is not defined"));
  const hostError = (value) => {
    let current = value;
    for (let depth = 0; depth < 16; depth += 1) {
      if (current === null || typeof current !== "object" || isProxy(current)) return false;
      if (current === Error.prototype) return true;
      current = Object.getPrototypeOf(current);
    }
    return false;
  };
  const ownData = (value, key) => {
    if (value === null || (typeof value !== "object" && typeof value !== "function") || isProxy(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  };
  return function createSession(input) {
    const token = newToken();
    const timeout = input.stepTimeoutMs;
    const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, OPTIONS);
    // displayErrors false: decorating a thrown error's stack would format it and run its name getter outside the timeout.
    const run = (source, filename) => new vm.Script(source, { filename }).runInContext(context, { timeout, displayErrors: false });
    const RealmTypeError = run("TypeError", "omega-orchestration-intrinsic.js");
    const referenceErrorPrototype = run("ReferenceError.prototype", "omega-orchestration-intrinsic.js");
    const networkImports = new WeakMap();
    const denyImport = (specifier) => {
      const error = new RealmTypeError(IMPORT_DISABLED);
      if (NETWORK_MODULES.has(specifier.replace(/^node:/u, ""))) networkImports.set(error, "an import of " + specifier.replace(/^node:/u, ""));
      throw error;
    };
    /**
     * Classifies native errors by realm prototype and an exact policy diagnostic. A script-thrown native
     * ReferenceError with that diagnostic classifies the same as a missing global; this is not a provenance check.
     */
    const networkDetail = (error) => {
      // Native brand and direct realm prototype, not a script-supplied name, message getter, or Proxy trap.
      if (!isNativeError(error) || isProxy(error) || Object.hasOwn(error, "name")) return undefined;
      const message = ownData(error, "message");
      const prototype = Object.getPrototypeOf(error);
      if (prototype === referenceErrorPrototype && MISSING_NETWORK_NAMES.has(message)) return message.slice(0, -" is not defined".length);
      if (prototype === RealmTypeError.prototype && message === IMPORT_DISABLED && networkImports.has(error)) return networkImports.get(error);
      return undefined;
    };
    const config = { maxAgents: input.maxAgents, maxItems: input.maxItems, capMessages: input.capMessages, roster: input.roster, argsText: input.argsText };
    const reportText = run(PRELUDE + "(" + JSON.stringify(token) + "," + JSON.stringify(JSON.stringify(config)) + ")", "omega-orchestration-prelude.js");
    const report = JSON.parse(String(reportText));
    let failed;
    // Strings only, read as own data properties: no getter or other realm code runs on this side.
    const ownText = (value, key, fallback) => { const text = ownData(value, key); return typeof text === "string" ? text.slice(0, 2000) : fallback; };
    // fromScript: the evaluation ran the script's own top-level code, so anything it threw synchronously came from code
    // that left the async wrapper. elapsed: host-side evidence for a timeout; the error's code alone is realm-controlled.
    const failWith = (error, fromScript, elapsed) => {
      if (failed !== undefined) return;
      // vm can fire its timeout a little before the host clock reaches it; a forged throw returns at once.
      if (elapsed >= timeout / 2 && ownData(error, "code") === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        failed = { reason: "step_timeout", name: "OrchestrationTimeoutError", message: "an evaluation ran longer than " + timeout + " ms" };
      } else if (!fromScript && hostError(error)) {
        failed = { reason: "engine_error", name: ownText(error, "name", "Error"), message: ownText(error, "message", "the engine failed") };
      } else {
        failed = { reason: "script_error", name: "Error", message: "the script threw outside its async body" };
      }
    };
    const exec = (thunk, fromScript) => {
      if (failed !== undefined) return;
      const begin = performance.now();
      try { thunk(); } catch (error) { failWith(error, fromScript === true, performance.now() - begin); }
    };
    const call = (op, text) => run('"use strict";__omegaBridge(' + JSON.stringify(token) + "," + JSON.stringify(op) + "," + JSON.stringify(text) + ");", "omega-orchestration-" + op + ".js");
    return {
      report,
      start() {
        let main;
        try {
          main = new vm.Script(
            '"use strict";__omegaBridge(' + JSON.stringify(token) + ',"start",(async () => {"use strict";\\n' + input.script + "\\n})());",
            { filename: "orchestration-script.js", lineOffset: -1, importModuleDynamically: denyImport }
          );
        } catch (error) {
          failed = { reason: "script_syntax_error", name: "SyntaxError", message: hostError(error) ? ownText(error, "message", "the script does not parse") : "the script does not parse" };
          return;
        }
        exec(() => { main.runInContext(context, { timeout, displayErrors: false }); }, true);
      },
      deliver(i, outcome) {
        exec(() => { call("deliver", JSON.stringify(outcome.ok ? { i, ok: true, text: outcome.text } : { i, ok: false, error: outcome.error })); });
      },
      drain() { exec(() => { call("drain", ""); }); },
      read() {
        let text;
        exec(() => {
          text = call("read", "");
          if (typeof text !== "string" || !text.startsWith('{"status":"failed",')) return;
          const detail = networkDetail(call("rejection", ""));
          if (detail === undefined) return;
          const state = JSON.parse(text);
          state.reason = "network_disabled";
          state.error = { name: "OrchestrationSandboxError", message: networkRefusal(detail, input.script) };
          text = JSON.stringify(state);
        });
        if (failed !== undefined) return JSON.stringify({ status: "failed", requests: [], logs: [], error: { name: failed.name, message: failed.message }, reason: failed.reason });
        return typeof text === "string" ? text : JSON.stringify({ status: "failed", requests: [], logs: [], error: { name: "Error", message: "the realm did not answer with text" }, reason: "engine_error" });
      },
      dispose() {}
    };
  };
})`;

/** How long the child's probe waits for each connect attempt before it reports the target as blocked. */
export const ORCHESTRATION_CHILD_PROBE_CONNECT_MS = 1000;

/**
 * The child's driver (`node -e`), the only program text a launcher passes; the script travels over stdin.
 *
 * Both directions use the paged framing of orchestration-script-ipc.ts. The child reads host pages under
 * {@link ORCHESTRATION_IPC_TO_CHILD_CAPS} with the same strict id and seq rules as the host's reader, and exits
 * with code 3 on a framing violation, an over-cap message, a reassembled message with an invalid shape, or a
 * message out of order. Every message it writes is paged.
 *
 * Order: the child sends `ready` (its permission attestation and a probe realm's report). It then takes exactly one
 * `{op:"probe", home, port, unixPath?}` and answers `{op:"probe", tcp, home, unix}` after trying a TCP connect to
 * 127.0.0.1:port, `fs.readdirSync(home)` and, when `unixPath` is given, a unix-socket connect; each is reported
 * as "connected" or "read" when it succeeded and "blocked" when it failed, was denied or did not connect within
 * {@link ORCHESTRATION_CHILD_PROBE_CONNECT_MS} (`unix` is "blocked" when no path was given). Only after the probe
 * does it take `start`, then `deliver`, answering each with one `state` message; `stop` ends the process.
 */
export const ORCHESTRATION_ENGINE_CHILD_SOURCE = `"use strict";
// A rejection the script leaves unhandled is the script's own state; it must not end the child.
process.on("unhandledRejection", () => {});
const vm = require("node:vm");
const net = require("node:net");
const fs = require("node:fs");
const { types } = require("node:util");
const { randomBytes } = require("node:crypto");
const createSession = (${ORCHESTRATION_ENGINE_FACTORY_SOURCE})(vm, () => randomBytes(16).toString("hex"), types.isProxy, types.isNativeError);
const PAGE_CHARS = ${ORCHESTRATION_IPC_PAGE_CHARS}, LINE_CHARS = ${ORCHESTRATION_IPC_MAX_LINE_CHARS};
const IN_CHARS = ${ORCHESTRATION_IPC_TO_CHILD_CAPS.maxMessageChars}, IN_PAGES = ${ORCHESTRATION_IPC_TO_CHILD_CAPS.maxPages};
const CONNECT_MS = ${ORCHESTRATION_CHILD_PROBE_CONNECT_MS};
const PAGE_KEYS = ["op", "id", "seq", "last", "data"];
const PROBE_KEYS = ["op", "home", "port", "unixPath"];
const violation = () => process.exit(3);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hasKeys = (value, keys) => isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const boundedInt = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const validStartInput = (input) => {
  if (!hasKeys(input, ["script", "argsText", "maxAgents", "maxItems", "stepTimeoutMs", "capMessages", "roster"])) return false;
  const { script, argsText, maxAgents, maxItems, stepTimeoutMs, capMessages, roster } = input;
  if (typeof script !== "string" || typeof argsText !== "string"
    || !boundedInt(maxAgents, 1, ${ORCHESTRATION_SCRIPT_MAXIMA.maxAgents})
    || !boundedInt(maxItems, 1, ${ORCHESTRATION_SCRIPT_MAXIMA.maxItems})
    || !boundedInt(stepTimeoutMs, ${B.minStepTimeoutMs}, ${ORCHESTRATION_SCRIPT_MAXIMA.stepTimeoutMs})
    || !hasKeys(capMessages, ["maxAgents", "maxItems"])
    || typeof capMessages.maxAgents !== "string" || typeof capMessages.maxItems !== "string"
    || !Array.isArray(roster) || !roster.every((entry) => hasKeys(entry, ["id", "allowed"]) && typeof entry.id === "string" && typeof entry.allowed === "boolean")) return false;
  try { JSON.parse(argsText); } catch { return false; }
  return true;
};
const validOutcome = (outcome) =>
  (hasKeys(outcome, ["ok", "text"]) && outcome.ok === true && typeof outcome.text === "string")
  || (hasKeys(outcome, ["ok", "error"]) && outcome.ok === false && typeof outcome.error === "string");
let outId = 0;
const send = (text) => {
  const id = outId;
  outId += 1;
  let offset = 0, seq = 0;
  do {
    const data = text.slice(offset, offset + PAGE_CHARS);
    offset += data.length;
    process.stdout.write('{"op":"page","id":' + id + ',"seq":' + seq + ',"last":' + (offset >= text.length) + ',"data":' + JSON.stringify(data) + "}\\n");
    seq += 1;
  } while (offset < text.length);
};
const permission = (() => {
  const model = process.permission;
  const has = (scope) => { try { return model === undefined || model.has(scope) !== false; } catch { return true; } };
  // Probed here, in the child's main context: a host object that leaks into the realm must not reach a compiler.
  let hostCodegen = true;
  try { Function(""); } catch (error) { hostCodegen = !(error instanceof EvalError); }
  return { fsRead: has("fs.read"), fsWrite: has("fs.write"), childProcess: has("child"), worker: has("worker"), addon: has("addon"), hostCodegen };
})();
let realm;
try {
  const probe = createSession({ script: "return 1;", argsText: "null", maxAgents: 1, maxItems: 1, stepTimeoutMs: 1000, capMessages: { maxAgents: "", maxItems: "" }, roster: [] });
  realm = probe.report;
} catch (error) {
  realm = { error: String(error && error.message) };
}
send(JSON.stringify({ op: "ready", v: ${JSON.stringify(ORCHESTRATION_ENGINE_PROTOCOL)}, node: process.versions.node, permission, realm }));
let inNext = 0, inChunks, inChars = 0;
const takePage = (line) => {
  if (line.length > LINE_CHARS) return violation();
  let page;
  try { page = JSON.parse(line); } catch { return violation(); }
  if (page === null || typeof page !== "object" || Array.isArray(page)) return violation();
  const keys = Object.keys(page);
  if (keys.length !== PAGE_KEYS.length || !keys.every((key) => PAGE_KEYS.includes(key))) return violation();
  const { op, id, seq, last, data } = page;
  if (op !== "page" || id !== inNext || typeof last !== "boolean" || typeof data !== "string" || data.length > PAGE_CHARS) return violation();
  const expected = inChunks === undefined ? 0 : inChunks.length;
  if (seq !== expected || expected + 1 > IN_PAGES || inChars + data.length > IN_CHARS) return violation();
  if (inChunks === undefined) inChunks = [];
  inChunks.push(data);
  inChars += data.length;
  if (!last) return undefined;
  const text = inChunks.join("");
  inChunks = undefined;
  inChars = 0;
  inNext += 1;
  let message;
  try { message = JSON.parse(text); } catch { return violation(); }
  if (!isRecord(message)) return violation();
  return message;
};
const reach = (open) => new Promise((resolve) => {
  let socket, settled = false;
  const settle = (outcome) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { if (socket !== undefined) socket.destroy(); } catch {}
    resolve(outcome);
  };
  const timer = setTimeout(() => settle("blocked"), CONNECT_MS);
  try {
    socket = open();
    socket.on("error", () => settle("blocked"));
    socket.on("connect", () => settle("connected"));
  } catch {
    settle("blocked");
  }
});
const probe = async (message) => {
  const { home, port, unixPath } = message;
  if (!Object.keys(message).every((key) => PROBE_KEYS.includes(key)) || typeof home !== "string" || home.length === 0
    || !Number.isSafeInteger(port) || port < 1 || port > 65535
    || (unixPath !== undefined && (typeof unixPath !== "string" || unixPath.length === 0))) return violation();
  const tcp = await reach(() => net.connect({ host: "127.0.0.1", port }));
  let read = "blocked";
  try { fs.readdirSync(home); read = "read"; } catch {}
  const unix = unixPath === undefined ? "blocked" : await reach(() => net.connect({ path: unixPath }));
  send(JSON.stringify({ op: "probe", tcp, home: read, unix }));
};
let session, probed = false;
let buffer = "";
let queue = Promise.resolve();
const tick = () => new Promise((resolve) => setImmediate(resolve));
const answer = async () => { await tick(); session.drain(); send('{"op":"state","state":' + session.read() + "}"); };
const handle = async (message) => {
  if (message.op === "probe" && !probed) {
    probed = true;
    await probe(message);
  } else if (message.op === "start" && probed && session === undefined) {
    if (!hasKeys(message, ["op", "input"]) || !validStartInput(message.input)) return violation();
    session = createSession(message.input);
    session.start();
    await answer();
  } else if (message.op === "deliver" && session !== undefined) {
    if (!hasKeys(message, ["op", "i", "outcome"]) || !Number.isSafeInteger(message.i) || message.i < 0 || !validOutcome(message.outcome)) return violation();
    session.deliver(message.i, message.outcome);
    await answer();
  } else if (message.op === "stop" && hasKeys(message, ["op"])) {
    process.exit(0);
  } else {
    violation();
  }
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    const message = takePage(line);
    if (message !== undefined) queue = queue.then(() => handle(message)).catch(() => process.exit(4));
  }
  if (buffer.length > LINE_CHARS) violation();
});
process.stdin.on("end", () => { queue.then(() => process.exit(inChunks === undefined && buffer.length === 0 ? 0 : 3)); });
`;

export interface OrchestrationEngineSession {
  readonly report: OrchestrationRealmReport;
  start(): void;
  deliver(i: number, outcome: OrchestrationEngineOutcome): void;
  drain(): void;
  /** The realm state since the previous read, as JSON text. */
  read(): string;
  dispose(): void;
}

type SessionFactory = (input: OrchestrationEngineSessionInput) => OrchestrationEngineSession;
let inlineFactory: SessionFactory | undefined;

/**
 * A session on a realm in this process. Used by the inline host (tests); the default host runs the same source in a
 * permission-confined child process.
 */
export function createOrchestrationEngineSession(input: OrchestrationEngineInput): OrchestrationEngineSession {
  if (inlineFactory === undefined) {
    const build = new vm.Script(ORCHESTRATION_ENGINE_FACTORY_SOURCE, { filename: "omega-orchestration-engine.js" }).runInThisContext() as (
      vmModule: typeof vm, newToken: () => string, isProxy: typeof utilTypes.isProxy, isNativeError: typeof utilTypes.isNativeError
    ) => SessionFactory;
    inlineFactory = build(vm, () => randomBytes(16).toString("hex"), utilTypes.isProxy, utilTypes.isNativeError);
  }
  return inlineFactory(orchestrationEngineSessionInput(input));
}

