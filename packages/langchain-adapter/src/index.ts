import type { JsonObject, JsonValue, ToolAnnotations, ToolDefinition } from "@omega/core";

/** Structural LangChain tool contract; importing the adapter does not load LangChain. */
export interface LangChainToolLike {
  /** The tool's registered name. */
  name: string;
  /** Description sent to the model. */
  description: string;
  /** Plain JSON Schema or a schema understood by the selected converter. */
  schema?: unknown;
  /** Invoke the tool, forwarding the run's cancellation signal. */
  invoke(input: unknown, config?: { signal?: AbortSignal | undefined }): Promise<unknown>;
}

/** Optional overrides and schema conversion for a LangChain tool. */
export interface LangChainToolOptions {
  /** Override the name without changing the source tool. */
  name?: string;
  /** Pass through explicit behavior hints; no read-only claim is inferred. */
  annotations?: ToolAnnotations;
  /** Convert a non-JSON schema without loading the optional LangChain peer. */
  toJsonSchema?: (schema: unknown) => JsonObject | Promise<JsonObject>;
}

function isJsonSchema(schema: unknown): schema is JsonObject {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  const prototype = Object.getPrototypeOf(schema);
  return (prototype === Object.prototype || prototype === null) &&
    !("_def" in schema) && !("~standard" in schema) &&
    (("type" in schema && schema.type === "object") || "properties" in schema);
}

async function inputSchema(schema: unknown, options: LangChainToolOptions): Promise<JsonObject> {
  if (schema === undefined) return { type: "object", properties: {} };
  if (isJsonSchema(schema)) return schema;
  let convert = options.toJsonSchema;
  if (!convert) {
    // Keep the module specifier dynamic so building the adapter does not require the optional peer.
    const modulePath = "@langchain/core/utils/json_schema";
    try {
      const module = await import(modulePath);
      convert = module.toJsonSchema;
    } catch (cause) {
      throw new Error("Schema conversion needs the optional peer dependency @langchain/core; install it or supply options.toJsonSchema.", { cause });
    }
    if (typeof convert !== "function") {
      throw new Error("The optional peer dependency @langchain/core must export utils/json_schema.toJsonSchema; supply options.toJsonSchema instead.");
    }
  }
  return convert(schema);
}

/** Wrap one tool asynchronously; schema conversion and invocation errors propagate to the caller. */
export async function fromLangChainTool(
  lcTool: LangChainToolLike,
  options: LangChainToolOptions = {}
): Promise<ToolDefinition> {
  // ToolRegistry has no name-format restriction; collection wrapping enforces its uniqueness rule.
  const name = options.name ?? lcTool.name;
  // Own property only: an annotation inherited through the options prototype is never applied.
  const annotations = Object.hasOwn(options, "annotations") ? options.annotations : undefined;
  return {
    name,
    description: lcTool.description,
    inputSchema: await inputSchema(lcTool.schema, options),
    ...(annotations === undefined ? {} : { annotations }),
    async execute(input, context): Promise<JsonValue> {
      const result = await lcTool.invoke(input, { signal: context.signal });
      if (typeof result === "string") return result;
      if (result !== null && typeof result === "object" && "content" in result && typeof result.content === "string") {
        return result.content;
      }
      const encoded = JSON.stringify(result);
      if (encoded === undefined) throw new TypeError("LangChain tool returned a non-serialisable value");
      return JSON.parse(encoded) as JsonValue;
    }
  };
}

/** Wrap tools in input order, rejecting duplicate resulting names before schema conversion starts. */
export async function fromLangChainTools(
  tools: readonly LangChainToolLike[],
  options: LangChainToolOptions = {}
): Promise<ToolDefinition[]> {
  const names = new Set<string>();
  for (const tool of tools) {
    const name = options.name ?? tool.name;
    if (names.has(name)) throw new Error(`Duplicate LangChain tool name: ${name}`);
    names.add(name);
  }
  return Promise.all(tools.map((tool) => fromLangChainTool(tool, options)));
}

export { fromLangChainRetriever, type LangChainRetrieverLike, type LangChainRetrieverOptions } from "./retriever.js";
export { fromLangChainChatModel, type LangChainChatModelLike, type LangChainChatModelOptions } from "./chat-model.js";
export {
  toLangGraphStore,
  InvalidLangGraphNamespaceError,
  type LangGraphStoreLike,
  type LangGraphStoreOptions,
  type LangGraphItem,
  type LangGraphSearchItem,
  type LangGraphSearchOptions,
  type LangGraphListNamespacesOptions,
  type LangGraphOperation,
  type LangGraphGetOperation,
  type LangGraphPutOperation,
  type LangGraphSearchOperation,
  type LangGraphListNamespacesOperation
} from "./langgraph-store.js";
