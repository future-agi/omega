import { types as utilTypes } from "node:util";
import { ownField } from "./own-fields.js";
import { chatPromptTemplate, messagesPlaceholder, promptTemplate } from "./prompt-templates.js";
import type { ChatPromptTemplate, PromptTemplate } from "./prompt-templates.js";
import type { Message } from "./types.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

type Example = Record<string, string>;

/** Select string-valued examples for an input. Built-in selectors snapshot additions and copy results. */
export interface ExampleSelector {
  /** Append an example; built-in selectors preserve insertion order. */
  addExample(example: Example): Promise<void> | void;
  /** Return examples in the order in which they should appear in the prompt. */
  selectExamples(input: Example): Promise<Example[]>;
}

/** Exactly one own examples/exampleSelector field must be supplied, including for an empty list. */
export interface FewShotExampleSource {
  /** Fixed examples, used in order. */
  readonly examples?: readonly Example[];
  /** Chooses examples per input instead of a fixed list. */
  readonly exampleSelector?: ExampleSelector;
}

/** Text few-shot configuration. Prefix and suffix use the same grammar as promptTemplate. */
export interface FewShotPromptTemplateOptions extends FewShotExampleSource {
  /** Template that renders one example. */
  readonly examplePrompt: PromptTemplate;
  /** Template rendered before the examples. */
  readonly prefix?: string;
  /** Template rendered after the examples, usually holding the user input. */
  readonly suffix: string;
  /** Separator between nonempty rendered blocks; defaults to two newlines. */
  readonly exampleSeparator?: string;
}

/** Asynchronous text prompt; only prefix/suffix variables are discoverable statically. */
export interface FewShotPromptTemplate {
  /** Variables found in the prefix and suffix. */
  readonly inputVariables: readonly string[];
  /** Values and examples are own enumerable string-valued data records, copied before use. */
  format(values: Example): Promise<string>;
}

/** Chat examples rendered with an existing chat template. */
export interface FewShotChatMessagesOptions extends FewShotExampleSource {
  /** Chat template that renders one example as messages. */
  readonly exampleMessages: ChatPromptTemplate;
}

/** Asynchronous message producer for an outer messagesPlaceholder. */
export interface FewShotChatMessages {
  /** Renders the selected examples as messages for the given input values. */
  formatMessages(values: Example): Promise<Message[]>;
}

/** Budget measured by getTextLength, not necessarily tokens. */
/** Candidate examples, considered in order. */
export interface LengthBasedExampleSelectorOptions {
  readonly examples: readonly Example[];
  /** Template used to measure each rendered example. */
  readonly examplePrompt: PromptTemplate;
  /** Total length budget for the input plus selected examples. */
  readonly maxLength: number;
  /** Defaults to the number of whitespace-separated words (empty/whitespace-only text costs zero). */
  readonly getTextLength?: (text: string) => number;
}

/** Optional maximal marginal relevance reranking of the nearest examples. */
export interface ExampleSelectorMMROptions {
  /** Candidate count; a safe integer >= k and >= 1. Defaults to max(20, k). */
  readonly fetchK?: number;
  /** Relevance weight in [0, 1]; defaults to 0.5. */
  readonly lambda?: number;
}

/** In-memory semantic selection with lazy batch embeddings and optional MMR. */
/** Candidate examples; embedded lazily on first selection. */
export interface SemanticSimilarityExampleSelectorOptions {
  readonly examples: readonly Example[];
  /** Embedder for examples and inputs. */
  readonly embedder: Pick<BatchMemoryEmbedder, "embedBatch">;
  /** Nonnegative safe integer; defaults to four. Zero performs no embedding calls. */
  readonly k?: number;
  /** Select these keys from both examples and inputs; absent/inherited keys are ignored. */
  readonly inputKeys?: readonly string[];
  /** When set, reranks the nearest examples for diversity. */
  readonly mmr?: ExampleSelectorMMROptions;
}

function invalid(path: string, expected: string): never {
  throw new TypeError(`Invalid ${path}: expected ${expected}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || utilTypes.isDate(value) || utilTypes.isMap(value) || utilTypes.isSet(value)
    || utilTypes.isRegExp(value) || utilTypes.isAnyArrayBuffer(value) || utilTypes.isArrayBufferView(value)
    || utilTypes.isPromise(value) || utilTypes.isWeakMap(value) || utilTypes.isWeakSet(value)
    || utilTypes.isBoxedPrimitive(value) || utilTypes.isNativeError(value)) invalid(path, "a data record");
  return value as Record<string, unknown>;
}

// Data never comes from prototypes or getters; collaborator methods may come from class prototypes.
function own(value: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid(String(key), "an own data property");
  return descriptor.value as unknown;
}

function option(value: object, key: string, fallback: unknown): unknown {
  const supplied = own(value, key);
  return supplied === undefined ? fallback : supplied;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string") invalid(path, "a string");
  return value;
}

function list<T>(value: unknown, path: string, convert: (item: unknown, path: string) => T): T[] {
  if (!Array.isArray(value)) invalid(path, "an array");
  const result: T[] = [];
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) invalid(`${path}[${index}]`, "an own array element");
    result.push(convert(own(value, index), `${path}[${index}]`));
  }
  return result;
}

function copyExample(value: unknown, path = "example"): Example {
  const source = record(value, path);
  const copy = Object.create(null) as Example;
  for (const key of Object.keys(source)) copy[key] = text(own(source, key), `${path}.${key}`);
  return copy;
}

function copyExamples(value: unknown): Example[] {
  return list(value, "examples", copyExample);
}

function method<T extends object, K extends keyof T>(value: T, key: K): Extract<T[K], Function> {
  record(value, String(key));
  const fn = ownField(value, key);
  if (typeof fn !== "function") invalid(String(key), "a method");
  return fn as Extract<T[K], Function>;
}

function exampleSource(options: Record<string, unknown>): (input: Example) => Promise<Example[]> {
  const hasExamples = Object.hasOwn(options, "examples");
  if (hasExamples === Object.hasOwn(options, "exampleSelector")) invalid("example source", "exactly one of examples or exampleSelector");
  if (hasExamples) {
    const examples = copyExamples(own(options, "examples"));
    return async () => copyExamples(examples);
  }
  const selector = record(own(options, "exampleSelector"), "exampleSelector") as unknown as ExampleSelector;
  const select = method(selector, "selectExamples");
  method(selector, "addExample");
  return async (input) => copyExamples(await select.call(selector, copyExample(input, "input")));
}

/**
 * Compose prefix, selected examples and suffix, joining nonempty blocks without trimming.
 * Prefix/suffix are parsed once; rendered example braces are never interpreted again.
 * inputVariables is the frozen first-occurrence union from prefix/suffix, not example fields
 * or a selector's undiscoverable requirements. Input values are own enumerable strings.
 * Static examples are copied at construction; dynamic selections are validated/copied per call.
 */
export function fewShotPromptTemplate(options: FewShotPromptTemplateOptions): FewShotPromptTemplate {
  const config = record(options, "options");
  const select = exampleSource(config);
  const examplePrompt = own(config, "examplePrompt") as PromptTemplate;
  const format = method(examplePrompt, "format");
  const prefix = promptTemplate(text(option(config, "prefix", ""), "prefix"));
  const suffix = promptTemplate(text(own(config, "suffix"), "suffix"));
  const separator = text(option(config, "exampleSeparator", "\n\n"), "exampleSeparator");
  return Object.freeze({
    inputVariables: Object.freeze([...new Set([...prefix.inputVariables, ...suffix.inputVariables])]),
    async format(values: Example): Promise<string> {
      const input = copyExample(values, "values");
      const start = prefix.format(input);
      const end = suffix.format(input);
      const examples = await select(input);
      return [start, ...examples.map((example) => text(format.call(examplePrompt, example), "formatted example")), end]
        .filter((block) => block !== "").join(separator);
    }
  });
}

/**
 * Render each selected example into messages in selection order, with full message validation
 * and deep copies using chatPromptTemplate's placeholder contract. Collaborator class methods
 * retain their receiver. This producer is asynchronous; await it before splicing into a chat.
 *
 * @example
 * const fewShot = fewShotChatMessages({
 *   examples: [{ question: "1 + 1?", answer: "2" }],
 *   exampleMessages: chatPromptTemplate([["user", "{question}"], ["assistant", "{answer}"]])
 * });
 * const chat = chatPromptTemplate([
 *   ["system", "Follow these examples"], messagesPlaceholder("examples"), ["user", "{question}"]
 * ]);
 * const messages = chat.formatMessages({
 *   examples: await fewShot.formatMessages({ question: "2 + 2?" }), question: "2 + 2?"
 * });
 */
export function fewShotChatMessages(options: FewShotChatMessagesOptions): FewShotChatMessages {
  const config = record(options, "options");
  const select = exampleSource(config);
  const template = own(config, "exampleMessages") as ChatPromptTemplate;
  const format = method(template, "formatMessages");
  const copier = chatPromptTemplate([messagesPlaceholder("messages")]);
  return Object.freeze({
    async formatMessages(values: Example): Promise<Message[]> {
      const selected = await select(copyExample(values, "values"));
      const result: Message[] = [];
      for (const example of selected) {
        const messages = copier.formatMessages({ messages: format.call(template, example) });
        for (const message of messages) result.push(message);
      }
      return result;
    }
  });
}

function nonnegative(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${path} must be a finite nonnegative number`);
  }
  return value;
}

function integer(value: unknown, path: string, minimum: number): number {
  const result = nonnegative(value, path);
  if (!Number.isSafeInteger(result) || result < minimum) throw new RangeError(`${path} must be a safe integer >= ${minimum}`);
  return result;
}

// Values only, in lexicographic key order, separated by one ASCII space. No coercion or toJSON.
function inputText(value: unknown, keys?: readonly string[]): string {
  const source = record(value, "input");
  const selected = keys ?? Object.keys(source).sort();
  return selected.filter((key) => Object.hasOwn(source, key)).map((key) => text(own(source, key), `input.${key}`)).join(" ");
}

/**
 * Choose the longest insertion-order prefix that fits maxLength minus the input text length.
 * Input text joins own enumerable string values in lexicographic key order with single spaces.
 * Each example costs getTextLength(examplePrompt.format(example)); exact fits are included,
 * selection stops at the first non-fitting example, and an over-budget input selects nothing.
 * Prefix/suffix/separator overhead is NOT counted. Reserve it in maxLength yourself.
 * Lengths must be finite and nonnegative; fractional custom units are allowed. Summation is
 * compensated, with a two-machine-epsilon relative tolerance at the example budget boundary.
 * Example lengths are computed once on construction/addExample, so the template/length function
 * should be stable.
 */
export function createLengthBasedExampleSelector(options: LengthBasedExampleSelectorOptions): ExampleSelector {
  const config = record(options, "options");
  const maxLength = nonnegative(own(config, "maxLength"), "maxLength");
  const template = own(config, "examplePrompt") as PromptTemplate;
  const format = method(template, "format");
  const suppliedLength = own(config, "getTextLength");
  if (suppliedLength !== undefined && typeof suppliedLength !== "function") invalid("getTextLength", "a function");
  const getLength = suppliedLength as ((text: string) => number) | undefined;
  const measure = (value: string): number => nonnegative(
    getLength ? getLength(value) : (value.trim() === "" ? 0 : value.trim().split(/\s+/u).length), "text length"
  );
  const entries: { example: Example; length: number }[] = [];
  const addExample = (value: Example): void => {
    const example = copyExample(value);
    const length = measure(text(format.call(template, copyExample(example)), "formatted example"));
    entries.push({ example, length });
  };
  for (const example of copyExamples(own(config, "examples"))) addExample(example);
  return Object.freeze({
    addExample,
    async selectExamples(input: Example): Promise<Example[]> {
      let used = measure(inputText(input));
      const result: Example[] = [];
      if (used > maxLength) return result;
      let correction = 0;
      for (const entry of entries) {
        // Compensated addition avoids accumulating subtraction error in fractional units.
        const increment = entry.length - correction;
        const next = used + increment;
        const tolerance = 2 * Number.EPSILON * Math.max(maxLength, next);
        if (!Number.isFinite(next) || (next > maxLength && next - maxLength > tolerance)) break;
        correction = (next - used) - increment;
        used = next;
        result.push(copyExample(entry.example));
      }
      return result;
    }
  });
}

function unitVector(value: unknown, path: string): number[] {
  const vector = list(value, path, (item, itemPath) => {
    if (typeof item !== "number" || !Number.isFinite(item)) invalid(itemPath, "a finite number");
    return item;
  });
  if (vector.length === 0) invalid(path, "a nonempty embedding dimension");
  let scale = 0;
  for (const item of vector) scale = Math.max(scale, Math.abs(item));
  if (scale === 0) return vector;
  // Scaling first avoids overflow/underflow even for very large or subnormal finite coordinates.
  const scaled = vector.map((item) => item / scale);
  const norm = Math.sqrt(scaled.reduce((sum, item) => sum + item * item, 0));
  return scaled.map((item) => item / norm);
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let score = 0;
  for (let index = 0; index < a.length; index++) score += a[index]! * b[index]!;
  return Math.max(-1, Math.min(1, score));
}

/**
 * Rank by descending cosine similarity, breaking ties by insertion order. Examples and queries
 * serialize as own string values in lexicographic key order joined with one ASCII space; keys
 * themselves are excluded. inputKeys filters BOTH sides, is sorted/snapshotted, and ignores missing
 * or inherited keys (including Object.prototype). Unselected query values are never read.
 * All example fields, even unselected ones, must be strings. This simple serialization is not
 * collision-free: different records can produce identical texts and consequently tied embeddings.
 *
 * Example embeddings use kind="document", query embeddings kind="query". Examples are lazy,
 * cached once after success, and concurrent selections share serialized cache fills. addExample
 * only snapshots/appends; its embedding is fetched on the next selection, never reembedding old
 * examples. Each selection sees the examples present when called, not later additions. Failed
 * batches are not cached and may be retried. Queries are embedded on every nonempty selection.
 * Returned vectors must be dense, finite, nonempty and dimension-matched across all calls. Zero
 * vectors have cosine zero. Provider errors propagate; this selector adds no fallback or network.
 *
 * MMR first picks the most similar example from the top fetchK candidates, then greedily maximizes
 * lambda * queryCosine - (1-lambda) * maxCosineToSelected. Score ties use original insertion order;
 * results stay in greedy selection order. At most k examples are returned. Empty sets/k=0 make no calls.
 */
export function createSemanticSimilarityExampleSelector(options: SemanticSimilarityExampleSelectorOptions): ExampleSelector {
  const config = record(options, "options");
  const examples = copyExamples(own(config, "examples"));
  const embedder = own(config, "embedder") as Pick<BatchMemoryEmbedder, "embedBatch">;
  const embedBatch = method(embedder, "embedBatch");
  const k = integer(option(config, "k", 4), "k", 0);
  const rawKeys = own(config, "inputKeys");
  const keys = rawKeys === undefined ? undefined : list(rawKeys, "inputKeys", text).sort();
  if (keys && new Set(keys).size !== keys.length) invalid("inputKeys", "unique keys");
  const rawMMR = own(config, "mmr");
  let mmr: { fetchK: number; lambda: number } | undefined;
  if (rawMMR !== undefined) {
    const settings = record(rawMMR, "mmr");
    const fetchK = integer(option(settings, "fetchK", Math.max(20, k)), "fetchK", Math.max(1, k));
    const lambda = nonnegative(option(settings, "lambda", 0.5), "lambda");
    if (lambda > 1) throw new RangeError("lambda must be between 0 and 1");
    mmr = { fetchK, lambda };
  }
  const vectors: number[][] = [];
  let dimensions: number | undefined;
  let pending = Promise.resolve();
  async function embed(texts: string[], kind: "document" | "query"): Promise<number[][]> {
    const batch = list(await embedBatch.call(embedder, texts, kind), "embeddings", unitVector);
    if (batch.length !== texts.length) invalid("embeddings", "one vector per text");
    const expected = dimensions ?? batch[0]!.length;
    if (batch.some((vector) => vector.length !== expected)) invalid("embedding dimensions", `exactly ${expected}`);
    dimensions = expected;
    return batch;
  }
  function cachedVectors(count: number): Promise<number[][]> {
    const task = pending.then(async () => {
      if (vectors.length < count) {
        const missing = examples.slice(vectors.length, count).map((example) => inputText(example, keys));
        const batch = await embed(missing, "document");
        for (const vector of batch) vectors.push(vector);
      }
    });
    // Keep the queue usable after failures, without caching a rejected batch.
    pending = task.then(() => undefined, () => undefined);
    return task.then(() => vectors.slice(0, count));
  }
  return Object.freeze({
    addExample(example: Example): void { examples.push(copyExample(example)); },
    async selectExamples(input: Example): Promise<Example[]> {
      const queryText = inputText(input, keys);
      const count = examples.length;
      if (count === 0 || k === 0) return [];
      const cached = await cachedVectors(count);
      const [query] = await embed([queryText], "query");
      const ranked = cached.map((vector, index) => ({ index, score: cosine(vector, query!) }))
        .sort((a, b) => b.score - a.score || a.index - b.index);
      if (!mmr) return ranked.slice(0, k).map(({ index }) => copyExample(examples[index]!));
      const candidates = ranked.slice(0, mmr.fetchK);
      const selected = [candidates.shift()!];
      while (selected.length < k && candidates.length > 0) {
        let best = 0;
        let bestScore = -Infinity;
        for (let index = 0; index < candidates.length; index++) {
          const candidate = candidates[index]!;
          let redundancy = -Infinity;
          for (const previous of selected) redundancy = Math.max(redundancy, cosine(cached[candidate.index]!, cached[previous.index]!));
          const score = mmr.lambda * candidate.score - (1 - mmr.lambda) * redundancy;
          if (score > bestScore || (score === bestScore && candidate.index < candidates[best]!.index)) {
            best = index;
            bestScore = score;
          }
        }
        selected.push(candidates.splice(best, 1)[0]!);
      }
      return selected.map(({ index }) => copyExample(examples[index]!));
    }
  });
}
