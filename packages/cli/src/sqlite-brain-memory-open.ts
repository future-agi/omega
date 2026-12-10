/**
 * sqlite-brain-memory-open.ts — composition-root opener for the durable activation store.
 *
 * The core {@link SqliteBrainMemoryBackend} keeps its no-embedder, byte-identical default (load-bearing for its
 * determinism tests). This CLI helper is the place where creds are in scope, so it can wire the `embed` similarity
 * port to the REAL semantic embedder (Vertex, Azure OpenAI or OpenAI) — turning the store's partial-match relevance
 * term from lexical Jaccard into meaning-based cosine — while staying fully injectable (pass `embed` to override; pass
 * a custom `embedder`). The default is OPT-IN, like the process-wide memory embedder: it is resolved only when
 * `OMEGA_SEMANTIC_RECALL=1`, because embedding sends memory text to a provider and bills an account, and a key
 * alone is not consent. Otherwise (or when no provider's keys are set) the store keeps lexical Jaccard.
 * The embedder is itself fail-soft, so a network blip degrades to lexical, never a broken recall.
 *
 * This mirrors how {@link createVertexGeminiProvider} selection lives at the model-resolver root, not in core.
 */
import {
  SqliteBrainMemoryBackend,
  type MemoryEmbedder,
  type SqliteBrainMemoryOptions,
} from "@omega/core";
import { resolveDefaultEmbedder, semanticRecallEnabled } from "./model-resolver.js";

export interface OpenSqliteBrainMemoryOptions extends SqliteBrainMemoryOptions {
  /** Credential/env source for resolving the default embedder, and for the `OMEGA_SEMANTIC_RECALL` opt-in (default process.env). */
  readonly env?: Record<string, string | undefined>;
  /** Explicit embedder to use instead of the auto-resolved default (e.g. a test stub). */
  readonly embedder?: MemoryEmbedder;
}

/**
 * Open the durable activation store, with the REAL semantic embedder as its similarity port when asked for.
 *
 * Precedence for the `embed` port: explicit `options.embed` → explicit `options.embedder` → auto-resolved embedder
 * (only when `OMEGA_SEMANTIC_RECALL=1` and a provider's keys are set) → undefined (core's lexical Jaccard
 * default). `:memory:` is allowed for tests.
 */
export async function openSqliteBrainMemory(
  databasePath: string,
  options: OpenSqliteBrainMemoryOptions = {}
): Promise<SqliteBrainMemoryBackend> {
  const { env, embedder, embed, ...rest } = options;
  const resolvedEmbedder = embedder ??
    (semanticRecallEnabled(env ?? process.env) ? resolveDefaultEmbedder(env !== undefined ? { env } : {}) : undefined);
  const embedPort = embed ?? (resolvedEmbedder !== undefined ? (text: string) => resolvedEmbedder.embed(text) : undefined);
  return SqliteBrainMemoryBackend.open(databasePath, {
    ...rest,
    ...(embedPort !== undefined ? { embed: embedPort } : {}),
  });
}
