/**
 * Helpers for the toolkit's `forge_tool` and `sync_tools` (agent-toolkit.ts): running forged code in a
 * sandbox instead of in-process, attaching tools from a shared store (composites rebuilt from their steps,
 * agent-toolkit-compose.ts), giving forged tools the governed profile's approval policy, and mirroring
 * tools the toolkit attaches into an app's own registry.
 */
import { compileImplementation } from "./forge-compile.js";
import { defineTool } from "./tools.js";
import { rebuildComposite } from "./agent-toolkit-compose.js";
import { attachedToolAnnotations, governedForgedToolApproval } from "./attached-tool-annotations.js";
import { isLegacyCompositeStub } from "./forged-composite-stub.js"; import { reservedBuiltInToolNameReason } from "./built-in-tool-identity.js";
import { restoreForgedToolDefinition } from "./forged-tool-restore.js";
import { executeForgedToolInSandbox, readForgeRuntimeSpec, type ForgeRuntimeSpec } from "./forge-sandbox-runtime.js";
import {
  compileForgedToolDefinition, isUntestedForgeStub,
  makeForgedToolRecord,
  upsertForgedToolRecord,
  type ForgedToolRecord,
  type ForgedToolStore,
} from "./forged-tool-persistence.js";
import type { ReversibleToolRegistry } from "./tool-self-extension.js";
import type { JsonObject, JsonValue, Sandbox, ToolAnnotations, ToolApprovalPolicy, ToolDefinition } from "./types.js";

/**
 * How the toolkit attaches forged tools. With an `approval` policy (the governed profile), each tool `forge_tool`
 * attaches or the store gives gets the forged annotations of `attachedToolAnnotations` with that policy, and a
 * stored record that runs in this process is compiled at its first approved call, not when it is attached, so
 * none of its code runs before the approver answers. Without one (the default profile), tools are attached
 * unannotated, as before, unless the registry is governed (`governToolRegistry`), whose policy then applies.
 */
export interface ForgedToolAttachOptions {
  readonly approval?: ToolApprovalPolicy;
}

function attachAnnotations(name: string, attach: ForgedToolAttachOptions): ToolAnnotations | undefined {
  return attachedToolAnnotations({ kind: "forged", name, approval: Object.hasOwn(attach, "approval") ? attach.approval : undefined }); // P-POLL: own only
}

/** Forged JS runs as a `node` script in the forge sandbox (see forge-sandbox-runtime.ts). */
export const FORGE_SANDBOX_NODE_SPEC: ForgeRuntimeSpec = { runtime: "sandbox", language: "node" };

/**
 * The script the sandbox runs for a forged body: the model's code as written, plus `const tool = <its
 * function>` so the node harness can call it. A function of several parameters gets the input's values
 * in key order, as the in-process path (`compileImplementation`) calls it. Null when the code names no
 * function (the same rule `compileImplementation` applies), so the forge fails closed. Nothing is
 * evaluated in-process.
 */
export function sandboxedForgeBody(code: string): string | null {
  if (code.trim().length === 0) return null;
  const named = /function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(code);
  const bound = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(code);
  const symbol = named?.[1] ?? bound?.[1];
  if (symbol === undefined) return null;
  if (symbol === "tool") return code;
  return (
    `${code}\nconst tool = (input) => ${symbol}.length > 1 && input !== null && typeof input === "object" && !Array.isArray(input)` +
    ` ? ${symbol}(...Object.values(input)) : ${symbol}(input);`
  );
}

/** Runs a forge smoke test in the sandbox. Returns an error message, or undefined when it passed. */
export async function sandboxedSmokeFailure(
  sandbox: Sandbox,
  body: string,
  input: JsonObject,
  expected: unknown
): Promise<string | undefined> {
  let got: JsonValue;
  try {
    got = await executeForgedToolInSandbox(sandbox, FORGE_SANDBOX_NODE_SPEC, body, input);
  } catch (error) {
    return `smoke test threw: ${maskedErrorText(error)}`;
  }
  if (expected !== undefined && JSON.stringify(got) !== JSON.stringify(expected)) {
    return maskedErrorText(`smoke test failed: got ${JSON.stringify(got)} expected ${JSON.stringify(expected)}`);
  }
  return undefined;
}

/** `forge_tool` with a forge sandbox: nothing the model wrote is evaluated in-process. */
export async function forgeInSandbox(
  registry: ReversibleToolRegistry,
  store: ForgedToolStore | undefined,
  sandbox: Sandbox,
  name: string,
  code: string,
  input: JsonObject,
  attach: ForgedToolAttachOptions = {}
): Promise<JsonValue> {
  const body = sandboxedForgeBody(code);
  if (body === null) {
    return { ok: false, error: "code did not define a single function (input)=>output" };
  }
  const smoke = declaredField(input, "smokeTest"); // the call's input, never Object.prototype's
  if (smoke !== null && typeof smoke === "object" && !Array.isArray(smoke) && declaresField(smoke, "input")) {
    const t = smoke as { input?: unknown; expected?: unknown };
    const failure = await sandboxedSmokeFailure(sandbox, body, (declaredField(t, "input") ?? {}) as JsonObject, declaredField(t, "expected"));
    if (failure !== undefined) return { ok: false, error: failure };
  }
  const record = makeForgedToolRecord({ ...recordFields(name, input), code: body, runtime: FORGE_SANDBOX_NODE_SPEC.runtime, language: "node" });
  const def = compileForgedToolDefinition(record, undefined, sandbox, attachAnnotations(name, attach));
  if (def === null) {
    return { ok: false, error: "failed to compile the forged tool definition" };
  }
  const persisted = attachAndPersist(registry, store, def, record);
  return { ok: true, attached: true, persisted, sandboxed: true, name, evidence: { name, persisted } };
}

/** `forge_tool` without a forge sandbox: the code is compiled and its smoke test run in this process. */
export async function forgeInProcess(
  registry: ReversibleToolRegistry,
  store: ForgedToolStore | undefined,
  name: string,
  code: string,
  input: JsonObject,
  attach: ForgedToolAttachOptions = {}
): Promise<JsonValue> {
  const impl = compileImplementation(code);
  if (impl === null) {
    return { ok: false, error: "code did not compile to a single function (input)=>output" };
  }
  // Executed verification BEFORE attachment (Voyager/Toolformer law: admit only what demonstrably works).
  const smoke = declaredField(input, "smokeTest"); // the call's input, never Object.prototype's
  if (smoke !== null && typeof smoke === "object" && !Array.isArray(smoke) && declaresField(smoke, "input")) {
    const t = smoke as { input?: unknown; expected?: unknown };
    try {
      const got = await impl((declaredField(t, "input") ?? {}) as JsonObject);
      if (declaredField(t, "expected") !== undefined && JSON.stringify(got) !== JSON.stringify(declaredField(t, "expected"))) {
        return { ok: false, error: maskedErrorText(`smoke test failed: got ${JSON.stringify(got)} expected ${JSON.stringify(declaredField(t, "expected"))}`) };
      }
    } catch (err) {
      return { ok: false, error: `smoke test threw: ${maskedErrorText(err)}` };
    }
  }
  const record = makeForgedToolRecord({ ...recordFields(name, input), code });
  const def = compileForgedToolDefinition(record, undefined, undefined, attachAnnotations(name, attach));
  if (def === null) {
    return { ok: false, error: "failed to compile the forged tool definition" };
  }
  const persisted = attachAndPersist(registry, store, def, record); // ATTACH to self — callable for the rest of this session.
  return { ok: true, attached: true, persisted, name, evidence: { name, persisted } };
}

/** The record fields a `forge_tool` call gives, other than its code. */
function recordFields(name: string, input: JsonObject): { name: string; description: string; inputSchemaProperties: JsonObject } {
  return {
    name,
    description: typeof declaredField(input, "description") === "string" ? declaredField(input, "description") as string : `forged tool ${name}`, // never Object.prototype's
    inputSchemaProperties:
      declaredField(input, "inputSchema") !== null && typeof declaredField(input, "inputSchema") === "object" && !Array.isArray(declaredField(input, "inputSchema"))
        ? (declaredField(input, "inputSchema") as JsonObject)
        : {},
  };
}

/** Registers the forged tool, and saves its record when there is a store. Returns whether it was saved. */
function attachAndPersist(registry: ReversibleToolRegistry, store: ForgedToolStore | undefined, def: ToolDefinition, record: ForgedToolRecord): boolean {
  registry.register(def);
  if (store === undefined) return false;
  store.save(upsertForgedToolRecord(store.load(), record));
  return true;
}

/**
 * The tool a stored record becomes. With a `sandbox`, a record that carries no sandbox runtime (one
 * forged in-process, by a teammate without a sandbox or before `forgeSandbox` was set) runs as a `node`
 * script there too, so no stored code is compiled in-process; one whose code defines no function is
 * null. The stored record is not changed. Without a sandbox, `restoreForgedToolDefinition`: compiled as is,
 * or, with an `approval` policy, compiled at its first call.
 */
function attachableDefinition(record: ForgedToolRecord, sandbox: Sandbox | undefined, attach: ForgedToolAttachOptions): ToolDefinition | null {
  const annotations = attachAnnotations(record.name, attach);
  if (sandbox === undefined || record.runtime === "sandbox") {
    return restoreForgedToolDefinition(record, { sandbox, annotations });
  }
  const body = sandboxedForgeBody(record.code);
  if (body === null) return null;
  return compileForgedToolDefinition({ ...record, code: body, runtime: "sandbox", language: "node" }, undefined, sandbox, annotations);
}

/** Why a record that is not a composite was not attached. */
function skipReason(record: ForgedToolRecord, sandbox: Sandbox | undefined): string {
  const reserved = reservedBuiltInToolNameReason(record.name);
  if (reserved !== undefined) return `${reserved}; it is not attached`;
  if (isUntestedForgeStub(record)) return `'${record.name}' is the untested stub an earlier version saved; it is not attached`;
  return readForgeRuntimeSpec(record) !== null && sandbox === undefined
    ? `'${record.name}' runs in a sandbox (runtime "sandbox"), and this toolkit has no forgeSandbox`
    : `'${record.name}': its code does not define one function`;
}

/**
 * What one sync attached, and which records it could not attach, with the reason for each: code that
 * defines no function, a sandbox record with no `forgeSandbox`, or a composite that cannot be rebuilt.
 */
export interface ForgedToolSyncResult {
  readonly added: string[];
  readonly skipped: string[];
  readonly reasons: Readonly<Record<string, string>>;
}

/**
 * `syncForgedToolsIntoRegistry`, also naming the records it skipped and why. Composites are rebuilt from
 * their steps after the other records, so a composite can wrap a tool attached by the same sync.
 */
export function syncForgedTools(
  registry: ReversibleToolRegistry,
  store: ForgedToolStore,
  sandbox?: Sandbox,
  requested: ForgedToolAttachOptions = {}
): ForgedToolSyncResult {
  // A governed registry's policy applies when the caller passes none, so its tools never arrive unannotated.
  const named = declaredField(requested, "approval"), governed = named === undefined ? governedForgedToolApproval(registry) : undefined;
  const attach: ForgedToolAttachOptions = governed !== undefined ? { approval: governed } : named !== undefined ? { approval: named } : {}; // P-POLL: never Object.prototype's
  const added: string[] = [];
  const skipped: string[] = [];
  const reasons: Record<string, string> = {};
  let composites: ForgedToolRecord[] = [];
  for (const record of store.load()) {
    if (registry.get(record.name) !== undefined) continue;
    if (record.composite !== undefined || isLegacyCompositeStub(record)) {
      composites.push(record);
      continue;
    }
    const def = attachableDefinition(record, sandbox, attach);
    if (def === null) {
      skipped.push(record.name);
      reasons[record.name] = skipReason(record, sandbox);
      continue;
    }
    registry.register(def);
    added.push(record.name);
  }
  // A composite whose part is another composite waits for that one: repeat while a pass attaches something.
  for (let progress = true; progress && composites.length > 0; ) {
    progress = false;
    const waiting: ForgedToolRecord[] = [];
    for (const record of composites) {
      const built = rebuildComposite(registry, record);
      if ("tool" in built) {
        registry.register(built.tool);
        added.push(record.name);
        progress = true;
      } else if (built.missing.some((name) => composites.some((other) => other.name === name && other !== record))) {
        waiting.push(record);
      } else {
        skipped.push(record.name);
        reasons[record.name] = built.reason;
      }
    }
    composites = waiting;
  }
  for (const record of composites) {
    skipped.push(record.name);
    reasons[record.name] = (rebuildComposite(registry, record) as { readonly reason: string }).reason;
  }
  return { added, skipped, reasons };
}

/**
 * Society-wide sharing: attach into `registry` every tool in the SHARED `store` it does not already have. When
 * all society members build their toolkit with the SAME store, a tool ONE member forges becomes available to
 * EVERY other member after a sync. Returns the names newly attached. This is the "a new tool is available to
 * anyone in the society" mechanism, built on the shared persistent store. With a `sandbox`, every attached
 * tool runs there, including records forged in-process; a record that cannot is skipped. A saved composite
 * is rebuilt from its steps when every tool it runs is in `registry`, and skipped otherwise. With
 * an `attach.approval` (one only `Object.prototype` holds does not count), each forged tool asks under that policy, and its stored code runs only after an approved
 * call, as in the toolkit's own sync with `fullAccess: false`. Without it, a governed registry (the `registry`
 * of a toolkit built with `fullAccess: false`) applies its own forged-tool policy; any other registry gets
 * forged tools with no annotations, so they run unasked unless the runtime's `unannotatedTools` is `"ask"`.
 */
export function syncForgedToolsIntoRegistry(registry: ReversibleToolRegistry, store: ForgedToolStore, sandbox?: Sandbox, attach: { readonly approval?: ToolApprovalPolicy } = {}): string[] {
  return syncForgedTools(registry, store, sandbox, attach).added;
}

/**
 * A `sync_tools` tool: pull in any tools teammates have shared (the society library) that you don't yet have.
 * `annotations` are the tool's own (the toolkit asks for it in the governed profile); `attach` is how the
 * tools it pulls in are attached.
 */
export function makeSyncTool(
  registry: ReversibleToolRegistry,
  store: ForgedToolStore,
  sandbox: Sandbox | undefined,
  annotations: ToolAnnotations,
  attach: ForgedToolAttachOptions = {}
): ToolDefinition {
  return defineTool({
    name: "sync_tools",
    description:
      "Pull in tools your teammates have created (the shared society library). Attaches any shared tool you " +
      "do not already have, so the whole society shares every forged tool. Call it when you suspect a teammate " +
      "built something useful.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations,
    execute(): JsonValue {
      const { added, skipped, reasons } = syncForgedTools(registry, store, sandbox, attach);
      return { ok: true, added, count: added.length, ...(skipped.length > 0 ? { skipped, reasons } : {}) };
    },
  });
}

/** The part of a tool registry the mirror needs. */
export interface ToolAttachTarget {
  get(name: string): ToolDefinition | undefined;
  register(tool: ToolDefinition): unknown;
  /**
   * Optional. When supported, a tool the mirror added and the toolkit later unregisters (such as
   * during a forge rollback) is removed here too.
   */
  unregister?(name: string): boolean;
}

/**
 * From now on, every tool registered in `registry` is also registered in `target` (unless `target`
 * already has that name), and a tool unregistered from `registry` is unregistered from `target` when
 * the mirror added it there and `target` can unregister. Installed after the toolkit's own tools, so
 * only tools added later (forged, composed, synced) are mirrored and a caller that copied
 * `toolkit.tools` into `target` is not hit with duplicates.
 */
export function mirrorRegistrations(registry: ReversibleToolRegistry, target: ToolAttachTarget): void {
  const mirrored = new Map<string, ToolDefinition>();
  const register = registry.register.bind(registry);
  const unregister = registry.unregister.bind(registry);
  registry.register = (tool: ToolDefinition) => {
    register(tool);
    if (target.get(tool.name) === undefined) {
      target.register(tool);
      mirrored.set(tool.name, tool);
    }
    return registry;
  };
  registry.unregister = (name: string) => {
    const removed = unregister(name);
    const tool = mirrored.get(name);
    if (removed && tool !== undefined) {
      mirrored.delete(name);
      if (target.unregister !== undefined && target.get(name) === tool) target.unregister(name);
    }
    return removed;
  };
}

// Reads that never take a field from Object.prototype (PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { declaredField, declaresField } from "./declared-field.js";
// Route B (fi-security cad0b365): smoke failures travel as tool content, so they carry only masked known values.
import { maskedErrorText } from "./known-value-error-text.js";
