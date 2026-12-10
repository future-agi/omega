import { AsyncLocalStorage } from "node:async_hooks";
import { traceEvent } from "../tracing.js";
import type { JsonObject, ModelProvider, TraceSink } from "../types.js";
import { ownField } from "../own-fields.js";
import { genAiToken } from "../runtime-model-response-telemetry.js";
import type { EmbedCallOptions } from "../embedder-pre-send-gate.js";
import { runWithActiveTraceRecorder } from "./active-trace-headers.js";
import { embeddingField, embeddingModelId, modelServerEndpoints, parseGenAiServerEndpoint } from "./embedding-telemetry-fields.js";

export { carryAppliedDefaultsReader, embeddingField, embeddingModelId, modelServerEndpoints, parseGenAiServerEndpoint, providerAppliedDefaults, providerAppliedDefaultsReaders } from "./embedding-telemetry-fields.js";

/** Internal: the configured HTTP destination for model.requested, not a public provider contract. */
export function modelServerTelemetry(provider: ModelProvider): JsonObject {
  const endpoint = modelServerEndpoints.get(provider);
  return endpoint === undefined ? {} : { serverAddress: endpoint.address, serverPort: endpoint.port };
}

type Recorder = (data: JsonObject) => Promise<void>;
const active = new AsyncLocalStorage<Recorder>();
const embeddingServerRecorders = new WeakMap<EmbedCallOptions, (endpoint: ReturnType<typeof parseGenAiServerEndpoint>) => void>();

/** Internal transport metadata; only an exact observation-owned call can receive it. */
export function recordEmbeddingServerEndpoint(call: EmbedCallOptions | undefined, endpoint: ReturnType<typeof parseGenAiServerEndpoint>): void {
  if (call !== undefined) embeddingServerRecorders.get(call)?.(endpoint);
}

/** Internal, run-local observation; detached work cannot record after its run settles. */
export async function runWithActiveEmbeddingRecorder<T>(trace: TraceSink, traceId: string, runId: string, body: () => Promise<T>): Promise<T> {
  let open = true;
  try {
    return await active.run(async (data) => {
      if (!open) return;
      try { await trace.record(traceEvent(traceId, runId, "model.embedded", data)); }
      catch { /* Telemetry must not turn a successful embedding into lexical fallback. */ }
    }, () => runWithActiveTraceRecorder(trace, traceId, runId, body));
  } finally { open = false; }
}

export function activeEmbeddingRecorder(): Recorder | undefined { return active.getStore(); }

/** Non-content metadata for one physical embedding request. */
export interface EmbeddingRequestInfo {
  /** Bounded provider identifier, for example `custom.vector`. Invalid identifiers suppress recording. */
  readonly provider: string;
  /** Optional model identifier; invalid identifiers are omitted. */
  readonly model?: string;
  /** Number of inputs in this request: a nonnegative safe integer. */
  readonly inputCount: number;
  /** HTTP(S) destination; only its hostname and effective port are recorded. */
  readonly endpoint?: string;
}

/** A physical request's return value and optional provider-reported token usage. */
export interface EmbeddingRequestResult<T> {
  /** Returned unchanged to the caller, never recorded. */
  readonly value: T;
  /** Provider-reported input tokens; only nonnegative safe integers are recorded. */
  readonly inputTokens?: number;
}

/**
 * Trace each physical embedding request, not each `embed()` call; cache hits must not call it.
 * Records only within an active run, without input text, vectors or error messages. Wrap retries
 * separately. Built-in embedding observations inside `send` are suppressed to avoid double counting.
 * Returns the request's value and rethrows its original error; telemetry failures do not alter either.
 */
export async function traceEmbeddingRequest<T>(info: EmbeddingRequestInfo, send: () => Promise<EmbeddingRequestResult<T>>): Promise<T> {
  const record = activeEmbeddingRecorder();
  let data: JsonObject | undefined;
  if (record !== undefined) {
    try {
      const providerName = genAiToken(embeddingField(info, "provider")), inputCount = embeddingField(info, "inputCount");
      if (providerName !== undefined && typeof inputCount === "number" && Number.isSafeInteger(inputCount) && inputCount >= 0) {
        const requestModel = embeddingModelId(embeddingField(info, "model"));
        const endpoint = parseGenAiServerEndpoint(embeddingField(info, "endpoint"));
        data = { providerName, inputCount, ...(requestModel === undefined ? {} : { requestModel }),
          ...(endpoint === undefined ? {} : { serverAddress: endpoint.address, serverPort: endpoint.port }) };
      }
    } catch { /* Unchecked metadata must not prevent the physical request. */ }
  }
  let embeddingStartedAt: string | undefined;
  const finish = async (failed: boolean, result?: EmbeddingRequestResult<T>): Promise<void> => {
    if (record === undefined || data === undefined || embeddingStartedAt === undefined) return;
    const embeddingEndedAt = new Date().toISOString();
    let inputTokens: unknown;
    try { inputTokens = embeddingField(result, "inputTokens"); } catch { /* Usage is optional telemetry. */ }
    await record({ ...data, embeddingStartedAt, embeddingEndedAt, failed,
      ...(typeof inputTokens === "number" && Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? { inputTokens } : {}),
      ...(failed ? { errorType: "embedding_error" } : {}) });
  };
  let result: EmbeddingRequestResult<T>;
  embeddingStartedAt = data === undefined ? undefined : new Date().toISOString();
  // Nested observations are suppressed only while send() is pending, even if this request's metadata was invalid;
  // work it started that records after it settles reaches the run's recorder again.
  let pending = true;
  const scoped = async (nested: JsonObject): Promise<void> => { if (!pending && record !== undefined) await record(nested); };
  try {
    result = await (record === undefined ? send() : active.run(scoped, send));
  } catch (error) {
    pending = false;
    await finish(true);
    throw error;
  }
  pending = false;
  await finish(false, result);
  return embeddingField(result, "value") as T;
}

const PROVIDERS = {
  openai: "openai", azure: "azure.ai.openai", gemini: "gcp.gemini", vertex: "gcp.vertex_ai",
  bedrock: "aws.bedrock", watsonx: "ibm.watsonx.ai", cohere: "cohere", cloudflare: "cloudflare", nomic: "nomic", voyage: "voyage",
  jina: "jina", mistral: "mistral_ai"
};

/** One physical request, beginning only at its admitted send and ending after response validation. */
export function observeEmbeddingRequest(adapter: string | undefined, model: unknown, inputCount: number, call?: EmbedCallOptions) {
  const providerName = genAiToken(adapter === undefined ? undefined : embeddingField(PROVIDERS, adapter));
  const requestModel = embeddingModelId(model), record = providerName === undefined ? undefined : activeEmbeddingRecorder();
  let embeddingStartedAt: string | undefined;
  let serverEndpoint: ReturnType<typeof parseGenAiServerEndpoint>;
  const observedCall = record === undefined ? call : { beforeSend: () => {
    // Lookup and invocation stay inside sendEmbeddingRequest's refusal-branding try, after preparation.
    const beforeSend = call == null ? undefined : ownField(call, "beforeSend");
    if (beforeSend != null) Reflect.apply(beforeSend, call, []);
    embeddingStartedAt = new Date().toISOString();
  } };
  if (record !== undefined && observedCall !== undefined) embeddingServerRecorders.set(observedCall, endpoint => { serverEndpoint = endpoint; });
  return {
    call: observedCall,
    finish: async (inputTokens: unknown, failed: boolean) => {
      if (record === undefined || embeddingStartedAt === undefined) return;
      await record({ embeddingStartedAt, embeddingEndedAt: new Date().toISOString(), inputCount, failed,
        ...(serverEndpoint === undefined ? {} : { serverAddress: serverEndpoint.address, serverPort: serverEndpoint.port }),
        ...(providerName === undefined ? {} : { providerName }), ...(requestModel === undefined ? {} : { requestModel }),
        ...(typeof inputTokens === "number" && Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? { inputTokens } : {}),
        ...(failed ? { errorType: "embedding_error" } : {}) });
    }
  };
}
