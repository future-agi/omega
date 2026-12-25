/**
 * watsonx-embedder.ts — semantic text embeddings from IBM watsonx.ai.
 *
 * Implements the memory layer's `MemoryEmbedder` port against
 *   POST <baseUrl>/ml/v1/text/embeddings?version=<date>   Authorization: Bearer <IAM access token>
 *   body { model_id, inputs: [...], project_id | space_id, parameters? { truncate_input_tokens } }
 *   resp { model_id, results: [{ embedding: number[] }, ...] }   in input order
 * Path, `version`, body and response as IBM documents them:
 * https://www.ibm.com/docs/en/watsonx/saas?topic=generation-text-embeddings (the example there sends up
 * to 1,000 inputs and `version=2024-05-02`). The credential is the same IBM Cloud IAM access token the
 * `watsonx:` chat route mints from the API key (`watsonx-iam.ts`), minted again once after a 401.
 * Vector lengths are from IBM's model-specs API (see KNOWN_DIMENSIONS); a live call is key-pending.
 *
 * watsonx's embedding models are symmetric: the kind is accepted and ignored.
 */

import { checkEmbeddingDimensions, createFailSoftEmbedder, embeddingHttpError, embeddingTimeout } from "./fail-soft-embedder.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import { createIbmIamTokenSource } from "./watsonx-iam.js";
import { embeddingField, observeEmbeddingRequest } from "./trace-context/active-embedding-recorder.js";
import { ownField } from "./own-fields.js";

/** The model used when `model` is not set. */
export const WATSONX_EMBEDDING_DEFAULT_MODEL = "ibm/granite-embedding-278m-multilingual" as const;
/** The `version` query parameter sent when `apiVersion` is absent: the date in IBM's embeddings example. */
export const WATSONX_EMBEDDING_DEFAULT_API_VERSION = "2024-05-02" as const;
const DEFAULT_BASE_URL = "https://us-south.ml.cloud.ibm.com";

/**
 * Vector lengths from IBM's public model-specs API (GET <region>/ml/v1/foundation_model_specs?filters=function_embedding).
 * The non-v2 `ibm/slate-*-english-rtrvr` models were withdrawn on 2025-11-12. The v2 slate models and
 * all-minilm-l6-v2 are deprecated (withdrawal 2027-01-12).
 */
const KNOWN_DIMENSIONS: Readonly<Record<string, number>> = {
  "ibm/granite-embedding-278m-multilingual": 768,
  "intfloat/multilingual-e5-large": 1024,
  "ibm/slate-125m-english-rtrvr-v2": 768, // deprecated
  "ibm/slate-30m-english-rtrvr-v2": 384, // deprecated
  "sentence-transformers/all-minilm-l6-v2": 384 // deprecated
};

/** The vector length of a watsonx embedding model this embedder knows, or `undefined`. */
export function watsonxEmbeddingDimensions(model: string): number | undefined {
  return KNOWN_DIMENSIONS[model.trim()];
}

export interface WatsonxEmbedderOptions {
  /** The IBM Cloud API key (`WATSONX_AI_APIKEY`), exchanged for an IAM access token. */
  readonly apiKey: string;
  /** The project the calls are billed to (`WATSONX_AI_PROJECT_ID`), sent as `project_id`. Set this or `spaceId`. */
  readonly projectId?: string;
  /** A deployment space, sent as `space_id`, instead of a project. */
  readonly spaceId?: string;
  /** The watsonx.ai embedding model, sent as `model_id`. @default "ibm/granite-embedding-278m-multilingual" */
  readonly model?: string;
  /** The regional API root (`WATSONX_AI_URL`). @default "https://us-south.ml.cloud.ibm.com" */
  readonly baseUrl?: string;
  /** The `version` query parameter, a date. @default "2024-05-02" */
  readonly apiVersion?: string;
  /** Where the API key is exchanged for a token. @default "https://iam.cloud.ibm.com/identity/token" */
  readonly iamTokenUrl?: string;
  /** The length of each vector; required for a model this embedder does not know. */
  readonly dimensions?: number;
  /** When set, sent as `parameters.truncate_input_tokens`, so an over-long text is cut instead of failing the request. */
  readonly truncateInputTokens?: number;
  /** The most texts sent in one request (watsonx takes up to 1,000). @default 100 */
  readonly maxBatch?: number;
  /** How long one request may take, in milliseconds; 0 or less sets no deadline. @default 30000 */
  readonly timeoutMs?: number;
  /** The `fetch` implementation for the IAM exchange and the calls. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Called with the reason when a request fails and fallback vectors are used instead. */
  readonly onFallback?: (reason: string) => void;
}

/**
 * Build a `MemoryEmbedder` backed by watsonx.ai. Its `id` is `watsonx-embedder:<model>@<length>`. Throws
 * only when built: for an empty key, no project or space, a bad `dimensions`, or an unknown model without it.
 */
export function createWatsonxEmbedder(options: WatsonxEmbedderOptions): BatchMemoryEmbedder {
  const label = "watsonx embed";
  const apiKey = (options.apiKey ?? "").trim();
  if (apiKey.length === 0) throw new Error("createWatsonxEmbedder: apiKey must not be empty.");
  if (options.projectId === undefined && options.spaceId === undefined) {
    throw new Error("createWatsonxEmbedder: set projectId or spaceId.");
  }
  const scope = options.projectId !== undefined ? { project_id: options.projectId } : { space_id: options.spaceId };
  const model = (options.model ?? WATSONX_EMBEDDING_DEFAULT_MODEL).trim();
  const known = watsonxEmbeddingDimensions(model);
  if (options.dimensions === undefined && known === undefined) {
    throw new RangeError(`createWatsonxEmbedder: the vector length of "${model}" is not known; set dimensions to the length it returns.`);
  }
  const dimensions = checkEmbeddingDimensions("createWatsonxEmbedder", options.dimensions ?? known);
  const version = encodeURIComponent(options.apiVersion ?? WATSONX_EMBEDDING_DEFAULT_API_VERSION);
  const url = `${(options.baseUrl ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, "")}/ml/v1/text/embeddings?version=${version}`;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetch ?? fetch;
  const iam = createIbmIamTokenSource({
    apiKey,
    providerId: "watsonx embedder",
    fetch: fetchImpl,
    ...(options.iamTokenUrl !== undefined ? { tokenUrl: options.iamTokenUrl } : {}),
    timeoutMs
  });
  const body = (texts: readonly string[]): string =>
    wellFormedJson({
      model_id: model,
      inputs: texts,
      ...scope,
      ...(options.truncateInputTokens !== undefined ? { parameters: { truncate_input_tokens: options.truncateInputTokens } } : {})
    });

  async function post(texts: readonly string[], call?: EmbedCallOptions, retry401 = false): Promise<number[][]> {
    const observation = observeEmbeddingRequest("watsonx", model, texts.length, call);
    try {
      const response = await sendEmbeddingRequest(fetchImpl, observation.call, url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${await iam.get()}` },
        body: body(texts),
        ...embeddingTimeout(timeoutMs)
      });
      if (ownField(response, "status") === 401 && retry401) {
        await observation.finish(undefined, true);
        iam.invalidate();
        return post(texts, call); // A separate attempt; no await here that would record its failure twice.
      }
      if (!ownField(response, "ok")) throw await embeddingHttpError(label, response);
      const results = embeddingField(await readModelJson(response), "results");
      const vectors = (Array.isArray(results) ? results : []).map((entry) => embeddingField(entry, "embedding"));
      if (vectors.length !== texts.length || vectors.some((vector) => !Array.isArray(vector) || vector.length !== dimensions || !vector.every((value) => typeof value === "number" && Number.isFinite(value)))) {
        throw new Error(`${label}: the response has invalid embeddings`);
      }
      await observation.finish(undefined, false);
      return vectors as number[][];
    } catch (error) { if (!isEmbeddingSendRefusal(error)) await observation.finish(undefined, true); throw error; }
  }

  async function request(texts: readonly string[], _kind: import("@omega/memory/machinery").MemoryEmbeddingKind | undefined, call?: EmbedCallOptions): Promise<number[][]> {
    return post(texts, call, true);
  }

  return createFailSoftEmbedder({
    id: `watsonx-embedder:${model}@${dimensions}`,
    dimensions,
    maxBatch: options.maxBatch ?? 100,
    asymmetric: false,
    label,
    request,
    onFallback: options.onFallback
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { sendEmbeddingRequest, isEmbeddingSendRefusal, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { wellFormedJson } from "./well-formed-json.js";
import { readModelJson } from "./sent-key-mask.js";
