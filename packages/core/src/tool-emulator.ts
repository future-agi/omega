import { restrictingField } from "./declared-field.js";
import { ownCopy, ownField, setOwn } from "./own-fields.js";
import { askHelperModel } from "./tool-model-call.js";
import type { JsonObject, JsonValue, ModelProvider, ToolAnnotations, ToolDefinition, ToolName } from "./types.js";

const UNANNOTATED = Symbol.for("omega.agent-tool.unannotated");
const TOOL_FIELDS = ["name", "description", "inputSchema", "annotations", "deferLoading", "projectResultForModel", "execute"] as const satisfies readonly (keyof ToolDefinition)[];
const ANNOTATION_FIELDS = ["title", "readOnly", "destructive", "idempotent", "openWorld", "risk", "dataClasses", "auth",
  "approval", "permissions", "evidence", "provenance", "resultMedia", "resultMediaRetention", "repeatPolicy", "idempotencyKeyArgument",
  "timeoutMs", "outputSchema", "metadata"] as const satisfies readonly (keyof ToolAnnotations)[];

/** Snapshot declared contract fields, not just enumerable ones, with the original getter receiver. */
function declaredCopy<T extends object>(source: T, fields: readonly (keyof T)[], holder: string, name: string): T {
  const copy = Object.create(null) as T;
  const enumerable = Reflect.ownKeys(source).filter((key) => Object.getOwnPropertyDescriptor(source, key)?.enumerable);
  for (const key of new Set<PropertyKey>([...fields, ...enumerable])) {
    const value = restrictingField(source, key, holder, name);
    if (value !== undefined || enumerable.includes(key as string | symbol)) setOwn(copy, key, value);
  }
  return copy;
}

/** One simulated execution; input contains own enumerable arguments, without the transport callId. */
export interface ToolEmulationRequest {
  readonly name: ToolName;
  readonly input: JsonObject;
  /** The execution context's signal, including any registry timeout signal. */
  readonly signal: AbortSignal | undefined;
}

export interface ToolEmulatorOptions {
  /** Caller-owned simulation (or model call), including its cost and cancellation handling. */
  readonly emulate?: (request: ToolEmulationRequest) => JsonValue | Promise<JsonValue>;
  /**
   * Emulate results with this model when no `emulate` callback is given: it sees the tool's name, description,
   * input schema and the call's arguments, and its text becomes the tool result. It adds one model call per
   * emulated call, so it is opt-in. A model error escapes to the registry; the real tool does not run.
   */
  readonly model?: ModelProvider;
  /** Restrict emulation to these names; absent selects all, an empty list selects none. */
  readonly only?: readonly ToolName[];
  /** Exclude these names, even when also present in only. */
  readonly except?: readonly ToolName[];
}

/**
 * Replace selected tool bodies without bypassing registry validation, error policy or runtime hooks.
 * Selected tools are shallow clones with merged metadata.emulated=true; others retain identity.
 * Unknown names in either selection list throw, even when the other list would exclude them.
 * Only own option fields are read. Errors escape to the registry; there is never a real-tool fallback.
 */
export function emulateTools(tools: readonly ToolDefinition[], options: ToolEmulatorOptions): ToolDefinition[] {
  // ownField also supports base-class fields, so explicitly require own properties for these options.
  const callback = Object.hasOwn(options, "emulate") ? ownField(options, "emulate") : undefined;
  const model = Object.hasOwn(options, "model") ? ownField(options, "model") : undefined;
  if (callback !== undefined && typeof callback !== "function") throw new TypeError("emulateTools requires an own emulate function.");
  if (callback === undefined && model === undefined) throw new TypeError("emulateTools requires an own emulate function or model.");
  const only = Object.hasOwn(options, "only") ? ownField(options, "only") : undefined;
  const except = Object.hasOwn(options, "except") ? ownField(options, "except") : undefined;
  const toolNames = tools.map((tool) => restrictingField(tool, "name", "The tool definition")!);
  const names = new Set(toolNames);
  for (const [label, selection] of [["only", only], ["except", except]] as const) {
    for (const name of selection ?? []) {
      if (!names.has(name)) throw new Error(`Unknown tool in emulateTools ${label}: ${name}`);
    }
  }
  const included = only === undefined ? names : new Set(only);
  const excluded = new Set(except);
  return tools.map((tool, index) => {
    const name = toolNames[index]!;
    if (!included.has(name) || excluded.has(name)) return tool;
    const copy = declaredCopy(tool, TOOL_FIELDS, "The tool definition", name);
    const source = ownField(copy, "annotations");
    const annotations = source == null ? Object.create(null) as ToolAnnotations
      : declaredCopy(source, ANNOTATION_FIELDS, "The tool's annotations object", name);
    setOwn(annotations, "metadata", { ...ownCopy(annotations.metadata), emulated: true });
    // Bookkeeping metadata must not turn an unannotated tool into an approved one under `ask`.
    // Preserve the same non-enumerable host marker used by agent-as-tool and the runtime.
    if (source == null || Object.getOwnPropertyDescriptor(source, UNANNOTATED)?.value === true) {
      Object.defineProperty(annotations, UNANNOTATED, Object.assign(Object.create(null) as PropertyDescriptor, {
        value: true, enumerable: false
      }));
    }
    // The copied projector must still run with the original tool as its receiver (private fields, helpers).
    const project = copy.projectResultForModel;
    return {
      ...copy,
      ...(typeof project === "function" ? { projectResultForModel: (output: JsonValue) => project.call(tool, output) } : {}),
      annotations,
      execute(input, context) {
        const args = ownCopy(input);
        putGivenCallIdOf(args, context);
        const signal = Object.hasOwn(context, "signal") ? ownField(context, "signal") : undefined;
        if (callback !== undefined) return callback({ name, input: args, signal });
        return emulateWithModel(model!, tool, name, args, signal);
      }
    };
  });
}

const EMULATOR_INSTRUCTIONS = "You simulate a tool. Given the tool's name, description, input schema and one call's arguments, "
  + "answer with the result the real tool would plausibly return, as plain text or JSON, and nothing else. Do not mention that it is simulated.";

async function emulateWithModel(model: ModelProvider, tool: ToolDefinition, name: ToolName, input: JsonObject, signal: AbortSignal | undefined): Promise<JsonValue> {
  const description = restrictingField(tool, "description", "The tool definition", name);
  const schema = restrictingField(tool, "inputSchema", "The tool definition", name);
  const text = await askHelperModel(model, "tool-emulator", EMULATOR_INSTRUCTIONS,
    `Tool: ${name}\nDescription: ${description ?? ""}\nInput schema: ${JSON.stringify(schema ?? {})}\nArguments: ${JSON.stringify(input)}`, signal);
  return text.trim();
}

// Imported last (imports are hoisted) so the lines above keep their numbers: the docs cite them.
import { putGivenCallIdOf } from "./given-call-id.js";
