import type {
  ContentPart,
  JsonObject,
  JsonValue,
  Modality,
  ModelToolSchema,
  ToolFormat,
  ToolAnnotations,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolMediaEmissionResult,
  ToolName,
  ToolResult
} from "./types.js";
import { recordToolResultFailure } from "./tool-result-failure.js";
import { validateAgainstSchema, formatSchemaErrors } from "./tool-contract.js";
import { ToolInputValidationError } from "./tool-input-validation-error.js";
import { scopedTool, scopedTools } from "./tool-scope.js";
import { assertToolTimeoutMs, checkRegisteredTool, checkToolDeferLoading, createToolTimeout, ToolTimeoutError, type ToolTimeout } from "./tool-guards.js";
import { createId } from "./id.js";
import { executeWithToolRetry, recordToolRegistryOptions, type ToolRetryOptions } from "./tool-retry.js";
import { ownField } from "./own-fields.js";
import { isSuspendableTool, isToolSuspension } from "./tool-suspension.js";
import { isSubagentModelRefusal } from "./subagent-model-scope.js"; import { toolWireBaseName } from "./tool-wire-aliases.js";
export type { ToolRetryOptions } from "./tool-retry.js";

/**
 * How execution exceptions settle: return a failed result (default), or rethrow the original value
 * after timeout/media cleanup. A selector receives that value and the call's id, name and arguments
 * (without the registry's transport-only `callId`). Validation and unknown-tool refusals stay results.
 */
export type ToolErrorPolicy = "return" | "raise" | ((error: unknown, call: ToolCall) => "return" | "raise");

/** Options for `new ToolRegistry(options)`. */
export interface ToolRegistryOptions {
  /**
   * Checks each tool call's input against the tool's `inputSchema` before the tool runs. Input that
   * fails (wrong type, missing required field, value outside an enum) gets a failed result the model
   * can repair, and the tool body never sees it. When `false`, the tool receives the input unchecked.
   *
   * `createOmega`, `runAgent` and `OmegaRuntime` turn it on for the registry they create unless
   * `validateToolInput` is `false`.
   *
   * @default false
   */
  readonly validateInput?: boolean;
  /**
   * The longest a tool call may run, in milliseconds. A call still running then gets a failed result
   * (`Tool <name> timed out after <n> ms.`) and its `context.signal` is aborted, so a tool that
   * honours the signal stops; the body itself cannot be killed. A tool's own `annotations.timeoutMs`
   * and an execution's `timeoutMs` take precedence. Off (no limit) when absent.
   */
  readonly toolTimeoutMs?: number;
  /** Execution-exception policy; defaults to "return". A per-execution policy takes precedence. */
  readonly toolErrors?: ToolErrorPolicy;
}

/**
 * The default run-scoped ceiling for media emitted by tools (the runtime's `toolMediaBudget` changes
 * it). The encoded-byte limit measures the JSON-shaped content parts kept in the transcript and
 * replayed to the model on every later request; bounding that representation bounds the media each
 * provider request carries.
 *
 * Sixteen parts preserves ordinary screenshot/crop workflows, and its context cost is modest: a
 * 1280x800 screenshot is ceil(1280/28) * ceil(800/28) = 1,334 visual tokens on Anthropic's documented
 * formula (`anthropic-media-token-bound.ts`), so 16 of them are about 21,000 input tokens per request.
 * 16 MiB admits two maximum-size `view_image` results (4.5 MiB raw is about 6 MiB base64 each) plus
 * their envelopes. A third full-size image, an unbounded crop loop, or a tool that emits many tiny parts
 * is rejected, unless it replaces older media from a tool whose `resultMediaRetention` is `"recent"`.
 */
export const OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN = 16;
export const OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN = 16 * 1024 * 1024;
const TOOL_MEDIA_MAX_NODES = 100_000;

export interface ToolMediaAdmissionLimits {
  /** The most media parts the budget holds at once, across every emission that shares it. */
  readonly maxParts: number;
  /** The most bytes the held parts may take as JSON (a base64 image counts at its encoded size). */
  readonly maxEncodedBytes: number;
}

/** Options for {@link ToolMediaAdmissionBudget.reserve}. */
export interface ToolMediaReserveOptions {
  /**
   * The parts show a state that later results replace (a screenshot of a changing screen), so a later
   * reservation that does not fit may evict them, oldest first. Only a budget created with `onEvict`
   * evicts; `ToolRegistry.execute` sets this for a tool whose `resultMediaRetention` is `"recent"`.
   */
  readonly replaceable?: boolean;
}

/** Options for {@link createToolMediaAdmissionBudget}. */
export interface ToolMediaAdmissionBudgetOptions {
  /**
   * Turns eviction on. When a reservation does not fit, the budget releases the oldest replaceable
   * reservations until it does (none when even releasing all of them would not make room), and calls
   * this with the parts of each one it released. The caller must then take exactly those part
   * objects out of what it sends to the model; the runtime replaces each with a text placeholder.
   * It runs inside `reserve`, which a tool's `emitMedia` calls, so it must be synchronous and must
   * not throw.
   */
  readonly onEvict?: (parts: readonly ContentPart[]) => void;
}

export interface ToolMediaAdmissionSnapshot extends ToolMediaAdmissionLimits {
  readonly admittedParts: number;
  readonly admittedEncodedBytes: number;
}

export type ToolMediaAdmissionReservation =
  | {
      readonly accepted: true;
      readonly parts: number;
      readonly encodedBytes: number;
      /** Release capacity when the owning tool fails after emitting media. Safe to call more than once. */
      readonly release: () => void;
    }
  | {
      readonly accepted: false;
      readonly parts: number;
      /** Omitted when the cheaper part-count gate already rejected the emission. */
      readonly encodedBytes?: number;
      readonly reason: string;
    };

export interface ToolMediaAdmissionBudget {
  /**
   * Synchronous by design: the check-and-reserve operation is atomic on the JavaScript event loop.
   * `options.replaceable` lets a later reservation evict these parts when the budget has `onEvict`.
   */
  reserve(parts: readonly ContentPart[], options?: ToolMediaReserveOptions): ToolMediaAdmissionReservation;
  /** The limits and how many parts and bytes have been admitted so far. */
  snapshot(): ToolMediaAdmissionSnapshot;
}

function jsonStringEncodedBytes(value: string): number {
  // Buffer.byteLength accounts for UTF-8. Add the bytes JSON escaping contributes without creating
  // a second copy of a potentially multi-megabyte base64 payload via JSON.stringify(value).
  let bytes = Buffer.byteLength(value, "utf8") + 2; // surrounding quotes
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      bytes += 1;
    } else if (code < 0x20) {
      bytes += 5;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
      } else {
        // JSON emits a lone surrogate as six ASCII bytes; Buffer counts its replacement as three.
        bytes += 3;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 3;
    }
  }
  return bytes;
}

/** Estimate the retained/provider-facing JSON bytes without serializing (and duplicating) payloads. */
function encodedMediaBytes(value: unknown, stopAfter: number): number {
  let bytes = 0;
  let visitedNodes = 0;
  const pending: unknown[] = [value];
  const add = (amount: number): void => {
    bytes = amount >= stopAfter - bytes ? stopAfter : bytes + amount;
  };

  while (pending.length > 0 && bytes < stopAfter) {
    // Media parts and metadata are JSON values, but stay fail-closed if a tool violates the type at
    // runtime with a cycle or an adversarially deep/wide object graph.
    if (visitedNodes >= TOOL_MEDIA_MAX_NODES) return stopAfter;
    visitedNodes += 1;
    const current = pending.pop();
    if (typeof current === "string") {
      add(jsonStringEncodedBytes(current));
    } else if (typeof current === "number") {
      add(Number.isFinite(current) ? String(current).length : 4);
    } else if (typeof current === "boolean") {
      add(current ? 4 : 5);
    } else if (current === null || current === undefined) {
      add(4);
    } else if (typeof current === "object") {
      if (Array.isArray(current)) {
        if (current.length + pending.length > TOOL_MEDIA_MAX_NODES - visitedNodes) return stopAfter;
        add(2 + Math.max(0, current.length - 1));
        for (let index = current.length - 1; index >= 0; index -= 1) pending.push(current[index]);
      } else {
        const record = current as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length + pending.length > TOOL_MEDIA_MAX_NODES - visitedNodes) return stopAfter;
        add(2 + Math.max(0, keys.length - 1));
        for (let index = keys.length - 1; index >= 0; index -= 1) {
          const key = keys[index]!;
          add(jsonStringEncodedBytes(key) + 1);
          pending.push(record[key]);
        }
      }
    } else {
      // Functions/symbols/bigints cannot be valid ContentPart JSON. Treat them as over-budget rather
      // than risking a later serializer failure or an unmeasured request representation.
      return stopAfter;
    }
  }
  return bytes;
}

/**
 * Detach tool-owned objects before retaining them in history, then freeze the entire snapshot.
 * Strings (including base64 payloads) are immutable and can be shared without copying their bytes;
 * every array/object descriptor is rebuilt as a plain JSON container. The node ceiling matches the
 * admission estimator, keeping the snapshot walk bounded even for malformed runtime values.
 */
function immutableMediaSnapshot<T>(parts: readonly T[], ownDataOnly = false): readonly T[] {
  type SourceContainer = readonly unknown[] | Record<string, unknown>;
  type TargetContainer = unknown[] | Record<string, unknown>;
  interface CloneFrame {
    readonly source: SourceContainer;
    readonly target: TargetContainer;
  }

  const root: unknown[] = [];
  const pending: CloneFrame[] = [{ source: parts, target: root }];
  let createdNodes = 1;

  const detach = (value: unknown): unknown => {
    if (
      value === null ||
      value === undefined ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      return value;
    }
    if (typeof value !== "object") {
      throw new Error("Tool media contains a non-JSON value and cannot be retained safely.");
    }
    createdNodes += 1;
    if (createdNodes > TOOL_MEDIA_MAX_NODES) {
      throw new Error(`Tool media exceeds the ${TOOL_MEDIA_MAX_NODES}-node snapshot limit.`);
    }
    const target: TargetContainer = Array.isArray(value) ? [] : Object.create(null) as Record<string, unknown>;
    pending.push({ source: value as SourceContainer, target });
    return target;
  };

  while (pending.length > 0) {
    const frame = pending.pop()!;
    if (ownDataOnly) {
      // Input capture never invokes accessors or a Proxy's get trap, including on nested containers.
      const descriptors = Object.getOwnPropertyDescriptors(frame.source as object);
      if (Array.isArray(frame.source) && descriptors.length!.value + createdNodes > TOOL_MEDIA_MAX_NODES) throw new Error("Tool input exceeds the snapshot limit.");
      if (Array.isArray(frame.source)) (frame.target as unknown[]).length = descriptors.length!.value as number;
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value") || typeof descriptor.value === "function") continue;
        if (++createdNodes > TOOL_MEDIA_MAX_NODES) throw new Error("Tool input exceeds the snapshot limit.");
        Object.defineProperty(frame.target, key, Object.assign(Object.create(null), { value: detach(descriptor.value), enumerable: true }));
      }
    } else if (Array.isArray(frame.source)) {
      if (frame.source.length + createdNodes > TOOL_MEDIA_MAX_NODES) {
        throw new Error(`Tool media exceeds the ${TOOL_MEDIA_MAX_NODES}-node snapshot limit.`);
      }
      const target = frame.target as unknown[];
      for (let index = 0; index < frame.source.length; index += 1) {
        target.push(detach(frame.source[index]));
      }
    } else {
      const source = frame.source as Record<string, unknown>;
      const keys = Object.keys(source);
      if (keys.length + createdNodes > TOOL_MEDIA_MAX_NODES) {
        throw new Error(`Tool media exceeds the ${TOOL_MEDIA_MAX_NODES}-node snapshot limit.`);
      }
      const target = frame.target as Record<string, unknown>;
      for (const key of keys) target[key] = detach(source[key]);
    }
    Object.freeze(frame.target);
  }

  return root as readonly T[];
}

function inputDescriptors(value: object): PropertyDescriptorMap {
  const descriptors = Object.create(null) as PropertyDescriptorMap;
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor) descriptors[key] = descriptor;
  }
  return descriptors;
}
const toolInputArrayDescriptors = inputDescriptors(Array.prototype); // Preserve methods, not live prototype links.
function mutableInputSnapshot(input: JsonObject, capturedId: (id: string | undefined) => void): JsonObject {
  const ancestors = new Set<object>(), root = Object.create(null) as { input: JsonObject };
  const prototype = Object.create(null, toolInputArrayDescriptors);
  const pending: Array<[unknown, object, string] | [object]> = Object.setPrototypeOf([[input, root, "input"]], prototype);
  while (pending.length > 0) {
    const frame = pending.pop()!;
    if (frame.length === 1) { ancestors.delete(frame[0]); continue; }
    const [value, parent, key] = frame;
    if (["function", "symbol", "bigint"].includes(typeof value)) throw new Error("Non-JSON input.");
    // IsArray checks the internal brand, not properties: it cannot invoke a Proxy get trap.
    const array = Array.isArray(value);
    const target = value === null || typeof value !== "object" ? value : array ? Object.setPrototypeOf([], prototype) : Object.create(null);
    Object.defineProperty(parent, key, Object.assign(Object.create(null), { value: target, enumerable: true, writable: true, configurable: true }));
    if (value === null || typeof value !== "object") continue;
    if (ancestors.has(value)) throw new Error("Cyclic input.");
    ancestors.add(value);
    pending.push([value]);
    const descriptors = inputDescriptors(value);
    // Retain the root id before a later child can fail; never revisit the caller's object.
    const field = parent === root && Object.hasOwn(descriptors, "callId") ? descriptors.callId : undefined;
    if (parent === root) capturedId(field?.enumerable && Object.hasOwn(field, "value") ? transportCallId(field.value) : undefined);
    const keys = array ? Array.from({ length: descriptors.length!.value as number }, (_, i) => String(i)) : Object.keys(descriptors);
    for (const property of keys.reverse()) {
      const descriptor = Object.hasOwn(descriptors, property) ? descriptors[property] : undefined;
      const data = descriptor?.enumerable && Object.hasOwn(descriptor, "value") && typeof descriptor.value !== "function";
      if (array && !data) throw new Error("Array input must have dense data elements.");
      if (data) pending.push([descriptor!.value, target as object, property]);
    }
  }
  return root.input;
}

function transportCallId(value: unknown): string | undefined {
  return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}

function inputCallId(input: JsonObject): string | undefined {
  try {
    const field = Reflect.getOwnPropertyDescriptor(input, "callId");
    return field && Object.hasOwn(field, "value") ? transportCallId(field.value) : undefined;
  } catch { return undefined; }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  ) && typeof (value as { readonly then?: unknown }).then === "function";
}

/**
 * Creates the per-run budget for media that tools emit: at most 16 parts and 16 MiB of encoded JSON by
 * default. A reservation over either limit is refused, unless `options.onEvict` is set and releasing
 * the oldest replaceable reservations makes room for it: those are evicted (released, and reported to
 * `onEvict`) and the new one is admitted.
 */
export function createToolMediaAdmissionBudget(
  limits: ToolMediaAdmissionLimits = {
    maxParts: OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
    maxEncodedBytes: OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN
  },
  options: ToolMediaAdmissionBudgetOptions = {}
): ToolMediaAdmissionBudget {
  const maxParts = Number.isFinite(limits.maxParts) ? Math.max(0, Math.floor(limits.maxParts)) : 0;
  const maxEncodedBytes = Number.isFinite(limits.maxEncodedBytes)
    ? Math.max(0, Math.floor(limits.maxEncodedBytes))
    : 0;
  const onEvict = options.onEvict, evictTargets = toolMediaEvictTargets(limits, maxParts, maxEncodedBytes);
  let admittedParts = 0;
  let admittedEncodedBytes = 0;
  // Replaceable reservations still held, oldest first (a Set iterates in insertion order), and their
  // totals: what eviction could free at most.
  interface Held {
    readonly parts: readonly ContentPart[];
    readonly release: () => boolean;
  }
  const replaceable = new Set<Held>();
  let replaceableParts = 0;
  let replaceableEncodedBytes = 0;

  const evictUntil = (fits: () => boolean): void => {
    for (const held of replaceable) {
      if (fits()) return;
      if (held.release()) onEvict!(held.parts);
    }
  };

  return {
    reserve(parts, reserveOptions) {
      const partCount = parts.length;
      const nextParts = admittedParts + partCount;
      const evictable = onEvict !== undefined && reserveOptions?.replaceable !== false;
      if (nextParts > maxParts && (!evictable || nextParts - replaceableParts > maxParts)) {
        return {
          accepted: false,
          parts: partCount,
          reason:
            `Tool media budget exceeded for this run (part count): ` +
            `the attempted emission would retain ${nextParts}/${maxParts} parts. ` +
            "Reuse already returned media or emit fewer/smaller items."
        };
      }
      if (partCount === 0) {
        return { accepted: true, parts: 0, encodedBytes: 0, release: () => undefined };
      }

      const encodedBytes = encodedMediaBytes(parts, maxEncodedBytes + 1);
      const nextEncodedBytes = admittedEncodedBytes + encodedBytes;
      if (
        nextEncodedBytes > maxEncodedBytes &&
        (!evictable || nextEncodedBytes - replaceableEncodedBytes > maxEncodedBytes)
      ) {
        return {
          accepted: false,
          parts: partCount,
          encodedBytes,
          reason:
            `Tool media budget exceeded for this run (encoded bytes): ` +
            `the attempted emission would retain ${nextEncodedBytes}/${maxEncodedBytes} encoded bytes. ` +
            "Reuse already returned media or emit fewer/smaller items."
        };
      }

      // Releasing every replaceable reservation makes room: release the oldest that must go (all down to
      // the `evictToParts` low-water mark at once when it is set and this reservation does not fit).
      const [partsTo, bytesTo] = evictTargets(partCount, encodedBytes, nextParts, nextEncodedBytes);
      evictUntil(() => admittedParts + partCount <= partsTo && admittedEncodedBytes + encodedBytes <= bytesTo);
      admittedParts += partCount;
      admittedEncodedBytes += encodedBytes;
      let active = true;
      const held: Held = {
        parts,
        release: () => {
          if (!active) return false;
          active = false;
          admittedParts -= partCount;
          admittedEncodedBytes -= encodedBytes;
          if (replaceable.delete(held)) {
            replaceableParts -= partCount;
            replaceableEncodedBytes -= encodedBytes;
          }
          return true;
        }
      };
      if (reserveOptions?.replaceable === true) {
        replaceable.add(held);
        replaceableParts += partCount;
        replaceableEncodedBytes += encodedBytes;
      }
      return {
        accepted: true,
        parts: partCount,
        encodedBytes,
        release: () => {
          held.release();
        }
      };
    },
    snapshot: () => ({ maxParts, maxEncodedBytes, admittedParts, admittedEncodedBytes })
  };
}

export interface ToolRegistryExecutionOptions {
  /** Retry thrown tool failures inside this authorized call; validation/timeout/abort failures never retry. */
  readonly toolRetry?: ToolRetryOptions;
  /** Runtime trace observer; attempt records contain no arguments or error text. */
  readonly onRetryAttempt?: (attempt: JsonObject) => void;
  /** Overrides the registry's execution-exception policy for this call only. */
  readonly toolErrors?: ToolErrorPolicy;
  /** Optional run-scoped aggregate gate. Omission preserves historical standalone registry behavior. */
  readonly mediaAdmission?: ToolMediaAdmissionBudget;
  /**
   * Live provider-delivery gate, evaluated synchronously before media consumes aggregate budget and
   * again at settlement. This is intentionally a callback: a provider may be rebound while an
   * asynchronous tool is running.
   */
  readonly supportsResultMedia?: (modalities: readonly Modality[]) => boolean;
  /**
   * Time limit for this call in milliseconds, used when the tool has no `annotations.timeoutMs`. The
   * runtime passes its `toolTimeoutMs` here. Falls back to the registry's `toolTimeoutMs`.
   */
  readonly timeoutMs?: number;
  /** Hard ceiling for this call, used to clamp annotations and model-provided timeout requests. */
  readonly maxTimeoutMs?: number;
  /** Human-readable setting name included in a timeout result when a configured limit applies. */
  readonly timeoutSource?: string;
}

type ToolMediaAdmissionRejectionReason = "budget_exceeded" | "provider_unsupported";

interface ToolMediaAdmissionRejection {
  readonly parts: number;
  readonly encodedBytes?: number;
  readonly reason: ToolMediaAdmissionRejectionReason;
  readonly message: string;
}

class ToolMediaAdmissionRejectedError extends Error {
  readonly rejection: ToolMediaAdmissionRejection;

  constructor(rejection: ToolMediaAdmissionRejection) {
    super(rejection.message);
    this.name = "ToolMediaAdmissionRejectedError";
    this.rejection = rejection;
  }
}

class ToolRequiredResultMediaMissingError extends Error {
  constructor(readonly missing: readonly string[]) {
    super(`Tool required result media was not delivered: ${missing.join(", ")}.`);
    this.name = "ToolRequiredResultMediaMissingError";
  }
}

/**
 * The set of tools a runtime can call, by name. `register` refuses duplicates and tools without a JSON
 * Schema `inputSchema`; `execute` validates input (when enabled), runs the tool, and turns a thrown
 * error into a failed `ToolResult` unless `toolErrors` selects "raise".
 *
 * @remarks Security: a registry you construct yourself does not validate input unless you pass
 * `{ validateInput: true }`; the registries `OmegaRuntime`, `createOmega` and `runAgent` create do.
 * Approval is not checked here: the runtime's approval gate runs before `execute`.
 */
export class ToolRegistry {
  private readonly tools: Map<ToolName, ToolDefinition> = new RegisteredToolMap(); // records each tool's registered name (registered-tool-name.ts)

  /**
   * `options.validateInput` checks every call against the tool's `inputSchema` before it runs. It is
   * off by default here; `OmegaRuntime`, `createOmega` and `runAgent` create their registry with it on.
   */
  constructor(private readonly options: ToolRegistryOptions = {}) {
    assertToolTimeoutMs(options.toolTimeoutMs, "ToolRegistry toolTimeoutMs"); recordToolRegistryOptions(this, options); // the options a runtime-run retry loop settles with (tool-retry.ts)
  }

  /**
   * Register a tool. Throws when the name is already registered, or when `inputSchema` is not a JSON Schema
   * object (for example a tool written with an OpenAI-style `parameters` field), so the mistake surfaces here
   * instead of as a TypeError in the middle of a run.
   */
  register(tool: ToolDefinition): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool already registered: ${tool.name}`);
    }
    const schema: unknown = tool.inputSchema;
    if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
      throw new Error(
        `Tool ${tool.name} has no inputSchema` +
          ("parameters" in tool
            ? " (did you mean inputSchema instead of parameters?)"
            : ' (expected a JSON Schema object such as { type: "object", properties: {} })')
      );
    }
    checkRegisteredTool(tool);
    assertNotSandboxApprovalToolName(tool.name); // reserved (sandbox-command-approval-gate.ts)
    assertNoCrossSourceWireCollision(this.tools, tool); this.tools.set(tool.name, tool); pinReturnsCommand(tool);
    return this;
  }

  /**
   * Removes the registry's tool under `name`. Returns `true` if it was removed and `false` if it
   * was absent. This does not remove a run-scoped tool or cancel execution in progress. If a later
   * model turn in the same run finds a previously offered name missing, it withdraws that name
   * with reason `removed` and refuses stale calls. Register the tool again to make it eligible for
   * a later offer.
   */
  unregister(name: ToolName): boolean {
    forgetRegisteredToolSource(this.tools, name); return this.tools.delete(name);
  }

  /**
   * Returns the tool registered under `name`, or `undefined`. Inside a run that scopes extra tools onto
   * this registry (`app.runWorkflow` does, for a workflow's own tools), a scoped tool of that name is
   * returned instead.
   */
  get(name: ToolName): ToolDefinition | undefined {
    return scopedTool(this, name) ?? this.registeredTool(name);
  }

  /**
   * Returns the tools with these names, in the order given, or every registered tool (and every tool
   * scoped onto this registry for the current run) when `names` is absent or empty. Throws
   * `Unknown tool requested by agent spec: <name>` for a name that is not registered.
   */
  list(names?: readonly ToolName[]): ToolDefinition[] {
    if (!names?.length) {
      const scoped = scopedTools(this);
      const registered = this.registeredTools();
      if (scoped.length === 0) return registered;
      const registeredNames = new Set(registered.map((tool) => tool.name));
      const scopedByName = new Map(scoped.map((tool) => [tool.name, tool]));
      return [
        ...registered.map((tool) => scopedByName.get(tool.name) ?? tool),
        ...scoped.filter((tool) => !registeredNames.has(tool.name))
      ];
    }
    return names.map((name) => {
      const tool = this.get(name);
      if (!tool) {
        throw new Error(`Unknown tool requested by agent spec: ${name}`);
      }
      return tool;
    });
  }

  /** The tool this registry itself holds under `name`, without the run's scoped tools. */
  protected registeredTool(name: ToolName): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  /** Every tool this registry itself holds, without the run's scoped tools. */
  protected registeredTools(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  /**
   * Returns the model-facing schemas (name, description, input schema, annotations and a `deferLoading: true`
   * flag) of the tools `list(names)` returns.
   */
  schemas(names?: readonly ToolName[]): ModelToolSchema[] {
    return this.list(names).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema, ...(ownField(tool, "deferLoading") === true ? { deferLoading: true } : {}),
      ...(ownField(tool, "format") !== undefined ? { format: ownField(tool, "format") as ToolFormat } : {}),
      ...(tool.annotations
        ? {
            metadata: {
              annotations: annotationsToJson(tool.annotations)
            }
          }
        : {})
    }));
  }

  /**
   * Validate the registry boundary without entering a tool body. Runtime hosts use this before
   * emitting physical-execution lifecycle events; execute() reuses it for standalone callers.
   */
  validateExecution(name: ToolName, input: JsonObject): ToolResult | undefined {
    return this.validateSnapshot(name, input);
  }

  private validateSnapshot(name: ToolName, input: JsonObject, captured?: (snapshot: JsonObject) => void): ToolResult | undefined {
    // Through `get`, so a registry that reads a live source (LiveToolRegistry) sees late tools.
    const tool = this.get(name);
    if (tool && this.options.validateInput) {
      let snapshotFailed = false;
      let callId: string | undefined;
      try { const call = input; input = mutableInputSnapshot(call, (id) => { callId = id; }); keepGivenCallId(call, input); captured?.(input); } catch {
        input = { callId: callId ?? `${name}_invalid` };
        snapshotFailed = true;
      }
      // Only root transport metadata is excluded; every argument comes from the inert snapshot.
      const args = Object.assign(Object.create(null), input) as JsonObject;
      putGivenCallId(args, tool, input);
      const validation = snapshotFailed ? { valid: false, errors: [{ path: "", message: "must be acyclic JSON with dense data arrays" }] } : validateAgainstSchema(args, checkedInputSchema(tool));
      if (!validation.valid) {
        return {
          id: inputCallId(input) ?? `${name}_invalid`,
          name,
          ok: false,
          content: null,
          error: toolInputErrorText(tool, args, new ToolInputValidationError(name, formatSchemaErrors(validation.errors) + expectedFields(tool, validation.errors)).message)
        };
      }
    }
    if (!tool) {
      return {
        id: inputCallId(input) ?? `missing_${name}`,
        name,
        ok: false,
        content: null,
        error: `Unknown tool: ${name}${didYouMean(name, () => [...this.registeredTools(), ...scopedTools(this)])}`
      };
    }
    return undefined;
  }

  /**
   * Runs one tool call and returns its `ToolResult`. Invalid input (when validation is on) and an
   * unknown tool return `ok: false` with an error the model can act on; an error thrown by the tool
   * body is returned the same way unless `toolErrors` selects "raise", which rethrows it after cleanup. An agent tool's
   * typed refusal of `context.subagentModel` (see `createAgentTool`) is rethrown whatever `toolErrors` selects.
   * The result's metadata records the call's duration.
   */
  async execute(
    name: ToolName,
    input: JsonObject,
    context: ToolExecutionContext,
    executionOptions: ToolRegistryExecutionOptions = {}
  ): Promise<ToolResult> {
    try {
      const invalid = this.validateSnapshot(name, input, (snapshot) => { input = snapshot; });
      if (invalid !== undefined) return invalid;
      const answer = refusedByHost(name, input, context?.sandbox?.root), forbidden = typeof answer === "object" ? await answer : answer;
      if (forbidden !== undefined) return { id: inputCallId(input) ?? `${name}_forbidden`, name, ok: false, content: null, error: forbidden };
      const tool = this.get(name)!;
      if (executionOptions.toolRetry !== undefined) {
        const args = { ...input };
        putGivenCallId(args, tool, input);
        const call: ToolCall = { id: inputCallId(input) ?? createId(name), name, arguments: args };
        return await executeWithToolRetry(executionOptions.toolRetry, tool, call, context.signal,
          (toolErrors) => this.executeOnce(tool, name, input, context, { ...executionOptions, toolErrors }, call.id),
          executionOptions.toolErrors ?? this.options.toolErrors ?? "return", executionOptions.onRetryAttempt);
      }
      return await this.executeOnce(tool, name, input, context, executionOptions);
    } catch (error) {
      // A failure crossing the tool boundary belongs to the tool call (retry and error callbacks too), except core's own subagent model refusal.
      throw isSubagentModelRefusal(error, ownField(context, "subagentModel")?.effective) ? error : forgetCoreRefusal(error);
    }
  }

  private async executeOnce(tool: ToolDefinition, name: ToolName, input: JsonObject,
    context: ToolExecutionContext, executionOptions: ToolRegistryExecutionOptions, callId = inputCallId(input)): Promise<ToolResult> {
    // MEASURED WALL TIME. This is the one place every tool body in every runtime is invoked and the one
    // place `ToolResult.metadata` is minted, so it is the only honest home for a per-call duration.
    // Downstream, `TaskStepResult.durationMs` reads exactly this key and `sandboxCpuMs` accrues from it —
    // no baseline tool ever set it, so every managed step reported `durationMs: 0` and the validated
    // `budget.perTask.maxSandboxCpuMs` dimension was a knob guaranteed never to fire.
    const startedAt = Date.now();
    const elapsed = (): number => Math.max(0, Date.now() - startedAt);
    const mediaReservations: Array<Extract<ToolMediaAdmissionReservation, { readonly accepted: true }>> = [];
    // The tool's own annotations only: a value a polluted Object.prototype carries never changes how the tool runs.
    const annotations = ownField(tool, "annotations");
    // Images are a sliding context window: the oldest image is replaceable even when a tool did not
    // opt into the generic `recent` retention policy. Other media keeps the declared policy.
    const replaceableMedia = (parts: readonly ContentPart[]): ToolMediaReserveOptions | undefined =>
      annotations?.resultMediaRetention === "recent" ||
      (annotations?.resultMediaRetention !== "run" && parts.some((part) => part.type === "image"))
        ? { replaceable: true }
        : undefined;
    const requiredResultMedia = new Set(annotations?.resultMedia ?? []);
    const collectedMedia: ContentPart[] = [];
    let omittedMediaParts = 0;
    let omittedMediaEncodedBytes = 0;
    let omittedMediaEncodedBytesKnown = true;
    let rejectedRequiredMedia: ToolMediaAdmissionRejection | undefined;
    let mediaAdmissionOmissionReason: ToolMediaAdmissionRejectionReason | undefined;
    let mediaEmissionOpen = true; const callExecution = toolCallExecution(context);
    const recordMediaOmission = (
      rejection: ToolMediaAdmissionRejection,
      parts: readonly ContentPart[]
    ): ToolMediaEmissionResult => {
      omittedMediaParts += rejection.parts;
      mediaAdmissionOmissionReason = rejection.reason;
      if (rejection.encodedBytes === undefined) {
        omittedMediaEncodedBytesKnown = false;
      } else {
        omittedMediaEncodedBytes += rejection.encodedBytes;
      }
      if (
        rejectedRequiredMedia === undefined &&
        parts.some((part) => requiredResultMedia.has(part.type))
      ) {
        rejectedRequiredMedia = rejection;
      }
      return { accepted: false, reason: rejection.reason, message: rejection.message };
    };
    const providerMediaRejection = (parts: readonly ContentPart[]): ToolMediaAdmissionRejection | undefined => {
      const modalities = new Set<Modality>();
      let malformedType = false;
      for (const part of parts as readonly { readonly type?: unknown }[]) {
        if (part.type === "text") continue;
        if (
          part.type === "image" || part.type === "audio" || part.type === "video" ||
          part.type === "file" || part.type === "event" || part.type === "search_result"
        ) {
          modalities.add(part.type);
        } else {
          malformedType = true;
        }
      }
      if (malformedType) {
        return {
          parts: parts.length,
          reason: "provider_unsupported",
          message: "Emitted tool-result media has an unsupported content-part type."
        };
      }
      const required = [...modalities];
      if (
        required.length === 0 ||
        executionOptions.supportsResultMedia === undefined ||
        executionOptions.supportsResultMedia(required)
      ) {
        return undefined;
      }
      return {
        parts: parts.length,
        reason: "provider_unsupported",
        message: `Active model provider cannot receive emitted tool-result media: ${required.join(", ")}.`
      };
    };
    const requestedTimeoutMs = annotations?.timeoutMs ?? executionOptions.timeoutMs ?? this.options.toolTimeoutMs;
    const maxTimeoutMs = executionOptions.maxTimeoutMs;
    const timeoutMs = maxTimeoutMs === undefined
      ? requestedTimeoutMs
      : Math.min(requestedTimeoutMs ?? maxTimeoutMs, maxTimeoutMs);
    const timeoutSource = timeoutMs !== undefined
      ? executionOptions.timeoutSource ?? (maxTimeoutMs !== undefined ? "toolMaxTimeoutMs" : undefined)
      : undefined;
    let timeout: ToolTimeout | undefined;
    const omissionMetadata = (): JsonObject => omittedMediaParts === 0
      ? {}
      : {
          mediaAdmissionOmitted: true,
          omittedMediaParts,
          mediaAdmissionOmissionReason: mediaAdmissionOmissionReason ?? "budget_exceeded",
          ...(omittedMediaEncodedBytesKnown ? { omittedMediaEncodedBytes } : {})
        };
    try {
      // Inside the try, so a bad per-call limit fails this call as a ToolResult instead of throwing.
      timeout = timeoutMs === undefined ? undefined : createToolTimeout(name, timeoutMs, context.signal, timeoutSource);
      // Give the tool a media sink so it can surface binary content (image/etc.) FOR THE MODEL
      // (e.g. view_image) without polluting its JSON `content`. Collected into ToolResult.media,
      // which the runtime renders as content parts. Byte-identical for tools that never emit.
      const toolCallId = inputCallId(input); const execContext: ToolExecutionContext = {
        ...context, ...(toolCallId !== undefined ? { toolCallId } : {}), ...givenCallIdInContext(tool, input, context),
        ...(timeout !== undefined ? { signal: timeout.signal } : {}), ...{ [TOOL_CALL_EXECUTION]: callExecution },
        emitMedia: (parts) => {
          // Tool callbacks can outlive the returned Promise (timers, detached event handlers). Once
          // execution settles, the sink is inert: late callbacks cannot consume budget or mutate a
          // ToolResult that the runtime may already have retained and sent to a provider.
          if (!mediaEmissionOpen) {
            return {
              accepted: false,
              reason: "execution_settled",
              message: "Tool execution has already settled; media was not retained."
            };
          }
          if (parts.length === 0) return { accepted: true };
          const providerRejection = providerMediaRejection(parts);
          if (providerRejection !== undefined) {
            return recordMediaOmission(providerRejection, parts);
          }
          // Reserve while room remains so ordinary budgets can report an omission immediately. A
          // run image window defers only its over-cap image emissions until commit; this prevents an
          // interim burst or a failed call from evicting already-committed images.
          const reservation = executionOptions.mediaAdmission?.reserve(parts, { replaceable: false });
          if (reservation !== undefined) {
            if (!reservation.accepted) {
              const imageWindow = (executionOptions.mediaAdmission as ToolMediaAdmissionBudget & { readonly __omegaImageEvictionWindow?: true }).__omegaImageEvictionWindow === true;
              const canDefer = imageWindow && replaceableMedia(parts) !== undefined;
              if (!canDefer) {
                return recordMediaOmission({
                  parts: reservation.parts,
                  ...(reservation.encodedBytes !== undefined ? { encodedBytes: reservation.encodedBytes } : {}),
                  reason: "budget_exceeded",
                  message: reservation.reason
                }, parts);
              }
            } else {
              mediaReservations.push(reservation);
            }
          }
          collectedMedia.push(...parts);
          return { accepted: true };
        }
      };
      const transcript = Reflect.getOwnPropertyDescriptor(context, "messages"); if (transcript !== undefined) Object.defineProperty(execContext, "messages", transcript);
      const execution = tool.execute(input, execContext);
      let content: JsonValue;
      if (isPromiseLike(execution)) {
        const settled = timeout === undefined ? Promise.resolve(execution) : timeout.race(Promise.resolve(execution));
        content = await settled.finally(() => {
          mediaEmissionOpen = false; settleToolCall(callExecution, timeout?.signal ?? context.signal);
          timeout?.dispose();
        }) as JsonValue;
      } else {
        mediaEmissionOpen = false;
        settleToolCall(callExecution, timeout?.signal ?? context.signal); timeout?.dispose();
        content = execution as JsonValue;
      }
      const settlementProviderRejection = providerMediaRejection(collectedMedia);
      if (settlementProviderRejection !== undefined) {
        for (const reservation of mediaReservations.splice(0)) reservation.release();
        recordMediaOmission(settlementProviderRejection, collectedMedia);
        collectedMedia.length = 0;
      }
      let retainedMedia: readonly ContentPart[] | undefined;
      if (executionOptions.mediaAdmission !== undefined && collectedMedia.length > 0) {
        // A single tool call can emit a burst larger than either window. Keep the newest image parts
        // for that call and report the omitted FIFO prefix; never evict older committed media here.
        // Audio and other modalities are never candidates for this local trim. This is deliberately
        // done before the final reservation: rejecting the whole frozen burst on bytes would deliver
        // zero images even when several fit under the run budget.
        const { maxParts, maxEncodedBytes } = executionOptions.mediaAdmission.snapshot();
        const omitted: ContentPart[] = [];
        while (
          collectedMedia.length > maxParts ||
          encodedMediaBytes(collectedMedia, maxEncodedBytes + 1) > maxEncodedBytes
        ) {
          const index = collectedMedia.findIndex((part) => part.type === "image");
          if (index < 0) break;
          omitted.push(collectedMedia[index]!);
          collectedMedia.splice(index, 1);
        }
        if (omitted.length > 0) {
          const omittedEncodedBytes = encodedMediaBytes(omitted, Number.MAX_SAFE_INTEGER);
          recordMediaOmission({
            parts: omitted.length,
            encodedBytes: omittedEncodedBytes,
            reason: "budget_exceeded",
            message: `Tool media budget retained ${collectedMedia.length} part${collectedMedia.length === 1 ? "" : "s"} from this burst within ${maxParts} parts and ${maxEncodedBytes} encoded bytes.`
          }, omitted);
        }
      }
      if (collectedMedia.length > 0) {
        // Clone only after the original representation passed final admission, so the detach walk is
        // bounded by the same byte/node envelope. Re-admit the frozen snapshot itself to guarantee
        // the retained representation — not a tool-owned precursor — is exactly what was measured.
        // Only this last reservation may be replaceable: its parts are the very objects the result
        // and the transcript keep, so a later eviction names exactly what to take out of context.
        retainedMedia = immutableMediaSnapshot(collectedMedia);
        if (executionOptions.mediaAdmission !== undefined) {
          for (const reservation of mediaReservations.splice(0)) reservation.release();
          while (retainedMedia.length > 0) {
            const retained = executionOptions.mediaAdmission.reserve(
              retainedMedia,
              replaceableMedia(retainedMedia) ?? { replaceable: false }
            );
            if (retained.accepted) {
              mediaReservations.push(retained);
              break;
            }
            const imageIndex = retainedMedia.findIndex((part) => part.type === "image");
            if (imageIndex < 0) {
              recordMediaOmission({
                parts: retained.parts,
                ...(retained.encodedBytes !== undefined ? { encodedBytes: retained.encodedBytes } : {}),
                reason: "budget_exceeded",
                message: retained.reason
              }, retainedMedia);
              retainedMedia = undefined;
              break;
            }
            const omittedPart = retainedMedia[imageIndex];
            if (omittedPart === undefined) break;
            retainedMedia = Object.freeze([
              ...retainedMedia.slice(0, imageIndex),
              ...retainedMedia.slice(imageIndex + 1)
            ]);
            recordMediaOmission({
              parts: 1,
              encodedBytes: encodedMediaBytes([omittedPart], Number.MAX_SAFE_INTEGER),
              reason: "budget_exceeded",
              message: retained.reason
            }, [omittedPart]);
          }
        }
      }
      const deliveredMedia = new Set((retainedMedia ?? []).map((part) => part.type));
      const missingRequiredMedia = [...requiredResultMedia].filter((modality) => !deliveredMedia.has(modality));
      if (missingRequiredMedia.length > 0) {
        if (rejectedRequiredMedia !== undefined) {
          throw new ToolMediaAdmissionRejectedError(rejectedRequiredMedia);
        }
        throw new ToolRequiredResultMediaMissingError(missingRequiredMedia);
      }
      return {
        id: callId ?? createId(name),
        name,
        ok: true,
        content,
        ...(retainedMedia !== undefined ? { media: retainedMedia } : {}),
        metadata: {
          durationMs: elapsed(),
          ...omissionMetadata(),
          ...(annotations ? { annotations: annotationsToJson(annotations) } : {})
        }
      };
    } catch (error) {
      mediaEmissionOpen = false; settleToolCall(callExecution, timeout?.signal ?? context.signal);
      timeout?.dispose();
      // A failed tool contributes no ToolResult.media or provider request parts, so return every
      // reservation it acquired. This keeps the aggregate limit strict without penalizing later
      // calls for media that was never retained.
      for (const reservation of mediaReservations) reservation.release();
      if (error instanceof ToolInputValidationError) {
        return {
          id: callId ?? `${name}_invalid`,
          name,
          ok: false,
          content: null,
          error: maskedToolErrorText(error)
        };
      }
      // A durable pause of a tool that declared it may suspend is not a tool failure: never retried, never answered as an
      // error result. Any other tool's ToolSuspension is an ordinary failure (lens #4425 P2-S2).
      if (isToolSuspension(error) && isSuspendableTool(tool)) throw error;
      // An agent tool's refusal of this run's own subagent model (agent-as-tool.ts) fails this run with its code.
      if (isSubagentModelRefusal(error, ownField(context, "subagentModel")?.effective)) throw error;
      const id = callId ?? createId(name);
      const toolErrors = executionOptions.toolErrors ?? this.options.toolErrors ?? "return";
      if (toolErrors === "raise") throw error;
      if (typeof toolErrors === "function") {
        const args = { ...input };
        putGivenCallId(args, tool, input);
        if (toolErrors(error, { id, name, arguments: args }) === "raise") throw error;
      }
      const failed: ToolResult = {
        id,
        name,
        ok: false,
        content: null,
        error: maskedToolErrorText(error),
        metadata: {
          durationMs: elapsed(),
          ...omissionMetadata(),
          ...(error instanceof ToolMediaAdmissionRejectedError
            ? {
                mediaAdmissionRejected: true,
                mediaAdmissionRejectionReason: error.rejection.reason,
                emittedMediaParts: error.rejection.parts,
                ...(error.rejection.encodedBytes !== undefined
                  ? { emittedMediaEncodedBytes: error.rejection.encodedBytes }
                  : {}),
                ...(error.rejection.reason === "provider_unsupported"
                  ? { providerToolResultMediaDenied: true }
                  : {})
              }
            : {}),
          ...(error instanceof ToolRequiredResultMediaMissingError
            ? { requiredResultMediaMissing: [...error.missing] }
            : {}),
          ...(error instanceof ToolTimeoutError ? { timedOut: true, timeoutMs: error.timeoutMs, ...(error.limitSource !== undefined ? { timeoutLimitSource: error.limitSource } : {}) } : {}),
          ...(annotations ? { annotations: annotationsToJson(annotations) } : {})
        }
      };
      recordToolResultFailure(failed, error, maskedToolErrorText); // the raised text, when the screen replaced it where the tool threw
      return failed;
    }
  }
}

/**
 * Returns the tool definition unchanged, for type inference; `tool()` adds shorthand schemas on top.
 * Throws a TypeError when the tool's own `deferLoading` is set and is not a boolean.
 */
export function defineTool<TInput extends JsonObject, TOutput extends JsonValue>(
  tool: ToolDefinition<TInput, TOutput>
): ToolDefinition<TInput, TOutput> {
  return checkToolDeferLoading(tool);
}

/** Returns a JSON copy of tool annotations, as sent to the model and recorded in traces. */
export function annotationsToJson(annotations: ToolAnnotations): JsonObject {
  return JSON.parse(JSON.stringify(annotations)) as JsonObject;
}

// The name a refusal gives a tool whose own `name` only a Proxy's get trap answers. At the end so that no line above it moves (the docs cite this file by line number).
import { checkedInputSchema, RegisteredToolMap, toolRegistrationSource } from "./registered-tool-name.js";

import { maskedErrorText as maskedToolErrorText } from "./known-value-error-text.js";

import { SANDBOX_COMMAND_APPROVAL_TOOL_NAME } from "./sandbox-command-approval-gate.js";
function assertNotSandboxApprovalToolName(name: string): void {
  if (name === SANDBOX_COMMAND_APPROVAL_TOOL_NAME) {
    throw new Error(`"${SANDBOX_COMMAND_APPROVAL_TOOL_NAME}" is the name of the approval request a sandbox command raises; a tool may not take it`);
  }
}

import { pinReturnsCommand } from "./tool-returns-command.js";
import { forgetCoreRefusal } from "./refusal-provenance.js";

const TOOL_INPUT_ERROR_MAX_CHARS = 2000;

/** A refused call's error: the tool's own `describeInputError` words when it gives usable ones, else the registry's message. */
function toolInputErrorText(tool: ToolDefinition, args: JsonObject, schemaError: string): string {
  try {
    const describe = ownField(tool, "describeInputError");
    if (typeof describe !== "function") return schemaError;
    const text: unknown = describe.call(tool, args, schemaError);
    return typeof text === "string" && text.trim().length > 0 && text.length <= TOOL_INPUT_ERROR_MAX_CHARS ? text : schemaError;
  } catch {
    return schemaError;
  }
}

const registryToolSources = new WeakMap<Map<ToolName, ToolDefinition>, Map<ToolName, string>>();

function assertNoCrossSourceWireCollision(tools: Map<ToolName, ToolDefinition>, tool: ToolDefinition): void {
  const newSource = toolRegistrationSource(tool);
  const wire = toolWireBaseName(tool.name);
  let sources = registryToolSources.get(tools);
  if (sources === undefined) {
    sources = new Map();
    registryToolSources.set(tools, sources);
  }
  for (const existingName of tools.keys()) {
    if (existingName === tool.name) continue;
    const existingSource = sources.get(existingName) ?? "host";
    if (existingSource === newSource) continue;
    if (toolWireBaseName(existingName) === wire) {
      throw new Error(
        `Tool "${tool.name}" (${newSource}) and tool "${existingName}" (${existingSource}) would share the model-facing name "${wire}". Rename one, or import the MCP server with a namePrefix.`
      );
    }
  }
  sources.set(tool.name, newSource);
}

function forgetRegisteredToolSource(tools: Map<ToolName, ToolDefinition>, name: ToolName): void {
  registryToolSources.get(tools)?.delete(name);
}

// Declared last so the lines above keep their numbers (docs cite them).

export interface ToolMediaAdmissionLimits {
  /**
   * Batched eviction: a reservation that does not fit releases the oldest replaceable reservations
   * until at most this many parts, and the same share of `maxEncodedBytes`, stay held besides the new
   * emission. Left out, it releases only what it needs, one at a time; an agent run on a route that
   * caches the conversation then uses half of `maxParts` instead.
   *
   * That route is one whose provider declares `keepsTurnHints` (Anthropic Messages and Bedrock Claude
   * with prompt caching on, OpenAI Responses), for an agent whose `promptCaching` is not `false`. Set
   * `evictToParts` to `maxParts` to evict one at a time there too.
   *
   * Without it, once the budget is full every new screenshot moves one old one out, so an early
   * message changes before every request and the provider's cached prompt prefix is lost on each
   * call. With it, the prefix changes once per batch (the byte mark is `evictToParts / maxParts` of
   * `maxEncodedBytes`, so large screenshots that fill the bytes first are batched too). With
   * 16 parts and `evictToParts: 8`, a one-image screenshot tool holds 9 to 16 screenshots and evicts
   * 8 at a time, once every 8 calls. A call whose media is 4 parts (a browser screenshot with its
   * full-page context image, each after its text label) evicts on every second call instead, and one
   * of 2 parts on every fourth.
   *
   * - The budget still evicts only when a reservation does not fit, so it never releases media while
   *   there is room, and the new emission always stays.
   * - The mark counts every held part, including media that cannot be evicted. When those alone reach
   *   it, each overflow releases every older replaceable reservation.
   * - With 0, each eviction keeps only the new emission; the view then refills to `maxParts`. Calls
   *   of one step can evict each other's media unseen, so keep the mark at least what one step emits.
   * - The model sees fewer media between batches (9 to 16 screenshots instead of 16 in the example).
   *
   * A whole number from 0 to `maxParts`: {@link createToolMediaAdmissionBudget} clamps a finite value
   * into that range and treats a value that is not a finite number as unset; the runtime's
   * `toolMediaBudget` option refuses one outside it.
   */
  readonly evictToParts?: number;
}

/**
 * The part and byte totals (the new emission included) that eviction for one reservation releases
 * down to: the ceilings, or the `evictToParts` low-water mark when it is set and the reservation
 * would take the budget over either ceiling.
 */
function toolMediaEvictTargets(
  limits: ToolMediaAdmissionLimits,
  maxParts: number,
  maxEncodedBytes: number,
): (partCount: number, encodedBytes: number, nextParts: number, nextEncodedBytes: number) => readonly [number, number] {
  const ceilings = [maxParts, maxEncodedBytes] as const;
  const value = limits.evictToParts;
  if (typeof value !== "number" || !Number.isFinite(value)) return () => ceilings;
  const lowParts = Math.min(maxParts, Math.max(0, Math.floor(value)));
  const lowBytes = maxParts === 0 ? 0 : Math.floor(maxEncodedBytes * (lowParts / maxParts));
  return (partCount, encodedBytes, nextParts, nextEncodedBytes) =>
    nextParts <= maxParts && nextEncodedBytes <= maxEncodedBytes
      ? ceilings
      : [Math.min(maxParts, lowParts + partCount), Math.min(maxEncodedBytes, lowBytes + encodedBytes)];
}

// Imported last (imports are hoisted) so the lines above keep their numbers: the docs cite them.
import { givenCallIdInContext, keepGivenCallId, putGivenCallId } from "./given-call-id.js"; import { refusedByHost } from "./call-cannot-run.js";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * How one execution of a tool body stands, for work the body starts with its context: a crew kicked off with
 * `{ within: context }` (crew-tasks.ts) reads it. On the context itself, not in the scope the work starts in: a queue that several calls
 * share starts one caller's work in the scope of another's. By its global name, so that nothing is exported for it.
 */
const TOOL_CALL_EXECUTION = Symbol.for("omega.tool.call-execution");
interface ToolCallExecution {
  settled: boolean;
  /** Whether the call's signal had aborted when the call settled. */
  stopped: boolean;
  /** Runs a function in the async scope of the call, where its trace is found. This file cannot read the trace itself: tracing imports it. */
  readonly inScope: ReturnType<typeof AsyncLocalStorage.snapshot>;
  /** How many pieces of work this execution has started, by what they are. */
  readonly started: Map<string, number>;
}

function toolCallExecution(outer: ToolExecutionContext): ToolCallExecution {
  // A call made by another call counts its work with that one's, because both stand under the same journal entry.
  const started = (ownField(outer as object, TOOL_CALL_EXECUTION as never) as ToolCallExecution | undefined)?.started ?? new Map<string, number>();
  return { settled: false, stopped: false, inScope: AsyncLocalStorage.snapshot(), started };
}

/** Marks an execution as settled, with what its signal said then. Only the first call counts. */
function settleToolCall(execution: ToolCallExecution, signal: AbortSignal | undefined): void {
  if (execution.settled) return;
  execution.settled = true;
  execution.stopped = signal?.aborted === true;
}

/** The longest name compared, and the most names a refusal lists: a model writes the called name, a server its tools' names. */
const HINT_NAME_CHARS = 128, HINT_TOOLS = 3, HINT_FIELDS = 20;

/** ` Did you mean "edit_file"?` for a call of a tool that is not there, or nothing when no tool has a similar name. */
function didYouMean(name: string, tools: () => readonly ToolDefinition[]): string {
  if (typeof name !== "string" || name.length > HINT_NAME_CHARS) return "";
  const asked = nameWords(name), found = new Map<string, number>();
  for (const tool of tools()) {
    const known: unknown = ownField(tool, "name");
    if (typeof known !== "string") continue;
    // The model reads both names as one (tool-wire-aliases.ts): a hint says nothing to it, and a run that goes on after an
    // approval knows this refusal by its plain text when it gives the names out again (tool-availability.ts).
    if (toolWireBaseName(known) === toolWireBaseName(name)) return "";
    if (known.length > HINT_NAME_CHARS) continue;
    const distance = nameDistance(asked, nameWords(known));
    if (distance !== undefined) found.set(known, distance);
  }
  const closest = [...found].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1)).slice(0, HINT_TOOLS);
  return closest.length === 0 ? "" : `. Did you mean ${closest.map(([known]) => JSON.stringify(known)).join(" or ")}?`;
}

/** `editFile`, `edit-file` and `edit_file` are the same words. */
function nameWords(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

/** How far apart two names are, or `undefined` when they are not similar: the same words, whole words more or less, or a few letters. */
function nameDistance(asked: string, known: string): number | undefined {
  if (asked === "" || known === "") return undefined;
  if (asked === known) return 0;
  if (asked.split("_").sort().join("_") === known.split("_").sort().join("_")) return 1;
  const [short, long] = asked.length < known.length ? [asked, known] : [known, asked];
  if (short.length >= 4 && `_${long}_`.includes(`_${short}_`)) return 1 + (long.length - short.length) / long.length;
  const letters = editDistance(asked, known);
  return letters <= Math.floor(long.length / 4) ? 1 + letters / long.length : undefined;
}

function editDistance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[right.length]!;
}

/**
 * `. Expected fields are command, cwd. Required is command` for a call with an argument that is missing or that the tool does
 * not take, else nothing. Plain words and commas only: the CLI tells its own notes from people's words by the marks in them.
 */
function expectedFields(tool: ToolDefinition, errors: ReturnType<typeof validateAgainstSchema>["errors"]): string {
  if (!errors.some(({ path, message }) => /^\/[^/]+$/.test(path) && (message === "is required" || message === "is not an allowed property"))) return "";
  try {
    const schema = checkedInputSchema(tool), properties: unknown = ownField(schema, "properties"), required: unknown = ownField(schema, "required");
    if (typeof properties !== "object" || properties === null || Array.isArray(properties)) return "";
    const fields = Object.keys(properties);
    if (fields.length === 0) return ". The tool takes no fields";
    const needed = Array.isArray(required) ? required.filter((key): key is string => typeof key === "string" && fields.includes(key)) : [];
    return `. Expected fields are ${fieldList(fields)}${needed.length === 0 ? "" : `. Required is ${fieldList(needed)}`}`;
  } catch {
    return ""; // a schema that cannot be read again gives the refusal without the list
  }
}

function fieldList(names: readonly string[]): string {
  const listed = names.slice(0, HINT_FIELDS).map((name) => name.slice(0, HINT_NAME_CHARS)).join(", ");
  return names.length > HINT_FIELDS ? `${listed} and ${names.length - HINT_FIELDS} more` : listed;
}
