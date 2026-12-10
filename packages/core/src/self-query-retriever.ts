import { ownField, setOwn } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";
import type { FilterExpr } from "./metadata-filters.js";
import type { Doc, VectorStore } from "./vector-store.js";
import { traceInvoke, traceRetrievalStep } from "./retriever-tracing.js";

/** A declared, own metadata field available to the query planner. Names are literal, not dotted paths. */
export interface SelfQueryAttribute {
  /** Metadata field name, matched literally. */
  name: string;
  /** What the field means, shown to the query planner. */
  description: string;
  /** Value type used to validate filter values. */
  type: "string" | "number" | "boolean" | "date";
}

type Scalar = string | number | boolean;

export type { FilterExpr };

/** A validated semantic query with an optional complete filter and opt-in result count. */
export interface SelfQueryPlan {
  /** Semantic search text. */
  query: string;
  /** Validated metadata filter, when the model proposed a valid one. */
  filter?: FilterExpr;
  /** Result count proposed by the model; used only when enableLimit is true. */
  limit?: number;
}

/** Inputs captured at construction; data fields must be own properties, methods may be class methods. */
export interface SelfQueryRetrieverOptions {
  /** Vector store searched with the plan's query and filter. */
  vectorStore: VectorStore;
  /** Model provider that writes the query plan. */
  provider: ModelProvider;
  /** Model identifier; defaults to the provider's id, including class getters. */
  model?: string;
  /** Short description of what the stored documents contain. */
  documentContents: string;
  /** Metadata fields the model may filter on. */
  attributes: readonly SelfQueryAttribute[];
  /** Default result count, a nonnegative safe integer; defaults to four. */
  k?: number;
  /** Only true enables a model-proposed limit; disabled limits are ignored without diagnostics. */
  enableLimit?: boolean;
  /** Cancels planning for every call, including calls with their own signal. */
  signal?: AbortSignal;
  /** Receives non-cancellation planning/provider errors. Observer throws/rejections are ignored; store errors propagate. */
  onError?: (error: Error) => void | Promise<void>;
}

/** A single-call planner and filtered vector-search adapter; calls are not cached. */
export interface SelfQueryRetriever {
  /** Make one provider call and return the validated plan without searching. */
  plan(question: string): Promise<SelfQueryPlan>;
  /** Plan then search, unless either signal cancels before search starts. Returns documents without scores. */
  invoke(question: string, options?: { signal?: AbortSignal }): Promise<Doc[]>;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Data is stricter than dependency methods: never consult even caller-defined prototypes.
function own(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function providerAborted(error: unknown): boolean {
  // DOMException.name and some provider Error codes are prototype accessors.
  const field = error instanceof DOMException || error instanceof Error ? ownField : own;
  try {
    if (field(error, "name") === "AbortError") return true;
    const code = field(error, "code");
    return code === "ABORT_ERR" || code === "ERR_ABORTED" || code === "UND_ERR_ABORTED";
  } catch { return false; }
}

function items(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError("Expected an array");
  return Array.from({ length: value.length }, (_, index) => {
    if (!Object.hasOwn(value, index)) throw new TypeError("Arrays must not contain holes");
    return own(value, String(index));
  });
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${label} must be a nonempty string`);
  return value;
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("Result counts must be nonnegative safe integers");
  }
  return value;
}

function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!object(value) || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new TypeError(`Filter node must contain exactly ${keys.join(", ")}`);
  }
}

function dateMillis(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const canonical = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z`
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) ? value.replace(/Z$/, ".000Z")
      : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ? value : undefined;
  if (canonical === undefined) return undefined;
  const milliseconds = Date.parse(canonical);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === canonical ? milliseconds : undefined;
}

function scalar(value: unknown, type: SelfQueryAttribute["type"]): Scalar | undefined {
  if (type === "date") return dateMillis(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  if (type === "boolean") return typeof value === "boolean" ? value : undefined;
  return typeof value === "string" ? value : undefined;
}

function validateFilter(value: unknown, attributes: Map<string, SelfQueryAttribute["type"]>): FilterExpr {
  const op = own(value, "op");
  if (op === "and" || op === "or") {
    exact(value, ["op", "args"]);
    const children = items(own(value, "args"));
    if (children.length === 0) throw new TypeError("and/or require nonempty args");
    // Validate every child before compiling; never retain a partial tree.
    return { op, args: children.map((child) => validateFilter(child, attributes)) };
  }
  if (op === "not") {
    exact(value, ["op", "arg"]);
    return { op, arg: validateFilter(own(value, "arg"), attributes) };
  }
  if (op !== "eq" && op !== "ne" && op !== "gt" && op !== "gte" && op !== "lt" && op !== "lte" && op !== "contains" && op !== "in") {
    throw new TypeError("Unknown filter operator");
  }
  exact(value, ["op", "attribute", "value"]);
  const attribute = text(own(value, "attribute"), "Filter attribute");
  const type = attributes.get(attribute);
  if (type === undefined) throw new TypeError(`Unknown filter attribute: ${attribute}`);
  if ((op === "contains" && type !== "string") || (["gt", "gte", "lt", "lte"].includes(op) && type === "boolean")) {
    throw new TypeError(`Operator ${op} is incompatible with ${type}`);
  }
  const operand = own(value, "value");
  const validateScalar = (input: unknown): Scalar => {
    if (scalar(input, type) === undefined) throw new TypeError(`Invalid ${type} filter operand for ${attribute}`);
    return input as Scalar;
  };
  return op === "in"
    ? { op, attribute, value: items(operand).map(validateScalar) }
    : { op, attribute, value: validateScalar(operand) };
}

function compile(filter: FilterExpr, attributes: Map<string, SelfQueryAttribute["type"]>): (doc: Doc) => boolean {
  if (filter.op === "and" || filter.op === "or") {
    const children = filter.args.map((child) => compile(child, attributes));
    return filter.op === "and" ? (doc) => children.every((child) => child(doc)) : (doc) => children.some((child) => child(doc));
  }
  if (filter.op === "not") {
    const child = compile(filter.arg, attributes);
    return (doc) => !child(doc);
  }
  // The logical variants above are exhausted; the in check also narrows the operand's shape.
  if (!("attribute" in filter)) throw new TypeError("Expected a comparison");
  const type = attributes.get(filter.attribute)!;
  const expected = Array.isArray(filter.value) ? filter.value.map((value) => scalar(value, type)!) : scalar(filter.value, type)!;
  return (doc) => {
    const actual = scalar(own(own(doc, "metadata"), filter.attribute), type);
    if (actual === undefined) return false;
    if (Array.isArray(expected)) return expected.includes(actual);
    switch (filter.op) {
      case "eq": return actual === expected;
      case "ne": return actual !== expected;
      case "contains": return typeof actual === "string" && typeof expected === "string" && actual.includes(expected);
      case "gt": return actual > expected;
      case "gte": return actual >= expected;
      case "lt": return actual < expected;
      case "lte": return actual <= expected;
      default: return false;
    }
  };
}

function replyText(response: unknown): string {
  const content = own(response, "content");
  if (typeof content === "string") return content;
  return items(content).map((part) => {
    if (own(part, "type") !== "text") return "";
    const value = own(part, "text");
    if (typeof value !== "string") throw new TypeError("Text blocks must contain own text strings");
    return value;
  }).join("");
}

function prompt(documentContents: string, attributes: SelfQueryAttribute[], enableLimit: boolean): string {
  const first = attributes[0];
  const example = first === undefined ? undefined : {
    op: "eq", attribute: first.name,
    value: first.type === "string" ? "example" : first.type === "number" ? 2020 : first.type === "boolean" ? true : "2020-01-01"
  };
  return [
    "Turn the user's question into a semantic search query and optional metadata filter. Return only a JSON object, without markdown.",
    `Document contents: ${documentContents}`,
    `Allowed attributes (use only these exact names and their declared types): ${JSON.stringify(attributes)}`,
    'Plan grammar: {"query": string, "filter"?: FilterExpr, "limit"?: number}. query must be nonempty. Omit unused fields; no extra fields or null filters.',
    'Comparison grammar: {"op":"eq"|"ne"|"gt"|"gte"|"lt"|"lte"|"contains","attribute":name,"value":scalar}, or {"op":"in","attribute":name,"value":[scalar,...]}.',
    'Logical grammar: {"op":"and"|"or","args":[FilterExpr,...]} (nonempty), or {"op":"not","arg":FilterExpr}. No other node fields are allowed.',
    "eq/ne/in support all declared types. in is membership in a same-type array (empty is allowed). contains is a case-sensitive string substring, not an array operation.",
    "gt/gte/lt/lte support finite numbers, dates and lexicographic strings, not booleans. Do not coerce numbers, strings or booleans.",
    "Dates accept integer epoch milliseconds in [-8640000000000000,8640000000000000], YYYY-MM-DD (UTC midnight), or YYYY-MM-DDTHH:mm:ss[.SSS]Z (exactly three fractional digits when present). Use valid calendar dates. Compare all dates as epoch milliseconds.",
    "Missing or incompatible metadata fails comparisons, including ne. not negates that result.",
    enableLimit ? "A requested limit may be a nonnegative safe integer (0 is valid); omit it when unspecified." : "Limits are disabled: omit limit.",
    'Example without constraints: {"query":"space exploration"}.',
    ...(example === undefined ? [] : [
      `Example comparison: ${JSON.stringify({ query: "relevant documents", filter: example })}`,
      `Example nested logic: ${JSON.stringify({ query: "relevant documents", filter: { op: "and", args: [example, { op: "not", arg: { op: "or", args: [{ ...example, op: "ne" }] } }] } })}`
    ])
  ].join("\n");
}

/**
 * Capture a provider and store, then make one tool-free generate call per plan/invoke.
 * Cancellation rejects without searching. Malformed JSON, invalid plans, or other provider errors fall back to the
 * original question. A bad filter is discarded as a whole while retaining a valid query and limit;
 * a bad enabled limit is reported and omitted, using k instead. Disabled limits are ignored.
 * This is best-effort retrieval, not an authorization boundary: invalid filters broaden the search.
 * Configuration errors throw synchronously; invalid question types and store errors reject.
 *
 * @example
 * ```ts
 * const retriever = createSelfQueryRetriever({
 *   provider, vectorStore, documentContents: "Movie summaries",
 *   attributes: [{ name: "year", description: "Release year", type: "number" }],
 *   enableLimit: true
 * });
 * const docs = await retriever.invoke("Two space movies released after 2020");
 * ```
 */
export function createSelfQueryRetriever(options: SelfQueryRetrieverOptions): SelfQueryRetriever {
  if (!object(options)) throw new TypeError("Options must be an object");
  const provider = own(options, "provider");
  const vectorStore = own(options, "vectorStore");
  if (!object(provider) || !object(vectorStore)) throw new TypeError("Own provider and vectorStore are required");
  const generate = ownField(provider, "generate");
  const search = ownField(vectorStore, "similaritySearch");
  if (typeof generate !== "function" || typeof search !== "function") throw new TypeError("Provider generate and store similaritySearch must be functions");
  const modelOption = own(options, "model");
  const model = text(modelOption === undefined ? ownField(provider, "id") : modelOption, "Model");
  const documentContents = text(own(options, "documentContents"), "documentContents");
  const kOption = own(options, "k");
  const k = count(kOption === undefined ? 4 : kOption);
  const enabled = own(options, "enableLimit");
  if (enabled !== undefined && typeof enabled !== "boolean") throw new TypeError("enableLimit must be a boolean");
  const enableLimit = enabled === true;
  const lifetimeSignal = own(options, "signal") as AbortSignal | undefined;
  const onError = own(options, "onError");
  if (onError !== undefined && typeof onError !== "function") throw new TypeError("onError must be a function");
  const types = new Map<string, SelfQueryAttribute["type"]>();
  const attributes = items(own(options, "attributes")).map((attribute): SelfQueryAttribute => {
    const name = text(own(attribute, "name"), "Attribute name");
    const description = text(own(attribute, "description"), "Attribute description");
    const type = own(attribute, "type");
    if (type !== "string" && type !== "number" && type !== "boolean" && type !== "date") throw new TypeError("Unknown attribute type");
    if (types.has(name)) throw new TypeError(`Duplicate attribute: ${name}`);
    types.set(name, type);
    return { name, description, type };
  });
  const instructions = prompt(documentContents, attributes, enableLimit);
  const report = (error: unknown): void => {
    try {
      if (typeof onError === "function") {
        const result: unknown = onError(error instanceof Error ? error : new Error(String(error)));
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch { /* Diagnostics must not break best-effort retrieval. */ }
  };
  const planUntraced = async (question: string, signal: AbortSignal | undefined): Promise<SelfQueryPlan> => {
    if (typeof question !== "string") throw new TypeError("Question must be a string");
    signal?.throwIfAborted();
    try {
      const agent: AgentSpec = { id: "omega-self-query-retriever", name: "Self-query retriever", model, instructions };
      const request: ModelRequest = {
        agent, messages: [{ role: "system", content: instructions }, { role: "user", content: question }],
        tools: [], modalities: ["text"], ...(signal === undefined ? {} : { signal })
      };
      const work: Promise<unknown> = Promise.resolve(Reflect.apply(generate, provider, [request]));
      const response = await promiseWithAbort(work, signal, () => new Error("Self-query planning aborted"));
      signal?.throwIfAborted();
      const parsed: unknown = JSON.parse(replyText(response));
      if (!object(parsed) || Object.keys(parsed).some((key) => !["query", "filter", "limit"].includes(key))) {
        throw new TypeError("Expected a query plan object without extra fields");
      }
      const result: SelfQueryPlan = { query: text(own(parsed, "query"), "Plan query") };
      if (Object.hasOwn(parsed, "filter")) {
        try { setOwn(result, "filter", validateFilter(own(parsed, "filter"), types)); }
        catch (error) { report(error); }
      }
      if (enableLimit && Object.hasOwn(parsed, "limit")) {
        try { setOwn(result, "limit", count(own(parsed, "limit"))); }
        catch (error) { report(error); }
      }
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (providerAborted(error)) throw error;
      report(error);
      return { query: question };
    }
  };
  const plan = (question: string, signal: AbortSignal | undefined): Promise<SelfQueryPlan> =>
    traceRetrievalStep({ stage: "query_transform", retriever: "self_query", query: question }, () => planUntraced(question, signal));
  return traceInvoke({
    plan: (question) => plan(question, lifetimeSignal),
    async invoke(question, callOptions) {
      const callSignal = own(callOptions, "signal") as AbortSignal | undefined;
      const signal = lifetimeSignal && callSignal && lifetimeSignal !== callSignal
        ? AbortSignal.any([lifetimeSignal, callSignal]) : callSignal ?? lifetimeSignal;
      const planned = await plan(question, signal);
      signal?.throwIfAborted();
      const filter = own(planned, "filter") as FilterExpr | undefined;
      const limit = own(planned, "limit") as number | undefined;
      return Reflect.apply(search, vectorStore, [planned.query, limit ?? k, filter === undefined ? undefined : compile(filter, types)]) as Promise<Doc[]>;
    }
  }, "self_query", enableLimit ? {} : { k });
}
