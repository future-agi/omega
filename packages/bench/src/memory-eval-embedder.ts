/**
 * The harness's OFFLINE embedder, and an honest statement of what it is not.
 *
 * ## Why this file has to exist
 *
 * `InMemoryMemoryStore` has three additive retrieval legs — embedding, graph, BM25 — and until now
 * the memory-eval harness could only ever turn ONE of them on. It constructed its store as
 * `new InMemoryMemoryStore({ graph: true })`, with no embedder and no lexical index, so every
 * LongMemEval and LoCoMo number this project has published describes the keyword+graph configuration
 * and says nothing at all about the other two legs. A defect in either leg was therefore invisible to
 * the benchmark: not "measured and found harmless", *unmeasurable*.
 *
 * ## What this embedder IS
 *
 * A hashing vectorizer: the standard, trained-nothing, dependency-free retrieval baseline that
 * scikit-learn ships as `HashingVectorizer(analyzer=..., norm="l2")`. Text is lowercased, split into
 * word unigrams and character 4-grams, each feature is hashed (FNV-1a) into one of `dims` buckets,
 * counts are accumulated and the vector is L2-normalised. Deterministic: same text, byte-identical
 * vector, no RNG, no clock, no network.
 *
 * The character n-grams are the reason this is usable here rather than decorative. A pure word-BOW
 * vectorizer can only produce a non-zero cosine when the record shares a whole token with the query —
 * and a record that shares a whole token already has a non-zero score from the keyword leg. Such an
 * embedder can NEVER re-admit a record, so it cannot exercise (or falsify) anything about the
 * re-admission path. Character n-grams overlap across morphology and compounds, so this vectorizer
 * does re-admit records the keyword leg scored zero, which is exactly the population under test.
 *
 * ## What this embedder is NOT
 *
 * It is **not a trained paraphrase model**. It has no synonymy: "payment terms" and "invoice
 * schedule" are as far apart for it as any two unrelated strings. Every number produced with it is a
 * number for *this* retriever, and must be labelled with it — which is why `--embedder` prints its id
 * into the `System under test:` line of every report rather than quietly changing the numbers.
 *
 * ## `--embedder vertex`, and why it does not break the no-model-calls rule
 *
 * The rule that matters is **a fixture must never be presented as a measurement**, and its enforcement
 * is that a report names the retriever that produced it. `vertex` resolves the REAL
 * `createVertexEmbedder` from ambient service-account credentials and is:
 *
 *  - **explicit** — it is never selected by a typo, and never substituted for a missing credential.
 *    `resolveEvalEmbedder("vertex")` THROWS when no credential resolves rather than quietly running
 *    the offline toy under the name of a model, which is precisely the substitution this file warns
 *    about in the paragraph above.
 *  - **labelled** — its id (`vertex-embedder:<model>`) is printed in `System under test:`, so a
 *    Vertex-arm number can never be read as an offline-arm number.
 *  - **falsifiable** — the adapter is fail-soft, so a dead network yields a lexical fallback vector
 *    that would silently degrade the arm. `--embedder vertex` therefore counts fallbacks and the run
 *    reports them; a number measured on a degraded arm is not a semantic number.
 *
 * It exists because every LongMemEval and LoCoMo figure this program has published was measured with
 * the embedding leg OFF, which made a leg we already shipped unmeasurable rather than merely unused.
 */

import {
  createServiceAccountTokenSource,
  createVertexEmbedder,
  type BatchMemoryEmbedder,
  type MemoryEmbedder,
  type ServiceAccount
} from "@omega/core";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

/** Default width. Large enough that hash collisions are noise, small enough to stay cheap. */
export const OFFLINE_EMBEDDER_DIMS = 512;

/** Character n-gram width. 4 is the usual fuzzy-match default. */
const CHAR_NGRAM = 4;

/** FNV-1a, 32-bit. Chosen because it is short, deterministic and specified elsewhere. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Build the offline hashing vectorizer.
 *
 * @param dims vector width. Reported in the embedder id so a report can never under-describe the run.
 */
export function createOfflineHashingEmbedder(dims = OFFLINE_EMBEDDER_DIMS): MemoryEmbedder {
  return {
    id: `offline-hashing-ngram-${dims}`,
    embed(text: string): number[] {
      const vector = new Array<number>(dims).fill(0);
      const lowered = text.toLowerCase();
      for (const word of lowered.split(/[^a-z0-9]+/g)) {
        if (word.length === 0) {
          continue;
        }
        const index = fnv1a(`w:${word}`) % dims;
        vector[index] = (vector[index] ?? 0) + 1;
      }
      const squashed = lowered.replace(/\s+/g, " ").trim();
      for (let i = 0; i + CHAR_NGRAM <= squashed.length; i += 1) {
        const index = fnv1a(`c:${squashed.slice(i, i + CHAR_NGRAM)}`) % dims;
        vector[index] = (vector[index] ?? 0) + 1;
      }
      let magnitude = 0;
      for (const value of vector) {
        magnitude += value * value;
      }
      magnitude = Math.sqrt(magnitude);
      if (magnitude === 0) {
        return vector;
      }
      return vector.map((value) => value / magnitude);
    }
  };
}

/** How many times the live embedder fell back to a lexical vector. Non-zero ⇒ the arm is not semantic. */
export interface EvalEmbedderFallbacks {
  count: number;
  readonly reasons: string[];
}

/** Env keys the CLI's own resolver reads, in the same order, so one arm cannot see a credential another cannot. */
const VERTEX_SA_ENV = ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"] as const;

function loadServiceAccount(filePath: string | undefined): ServiceAccount | undefined {
  if (filePath === undefined || filePath.length === 0 || !(path.isAbsolute(filePath) || path.win32.isAbsolute(filePath))) return undefined;
  try {
    if (!statSync(filePath).isFile()) return undefined;
    const sa = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ServiceAccount>;
    if (typeof sa.private_key === "string" && typeof sa.client_email === "string") return sa as ServiceAccount;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * The Vertex service account and project from ambient credentials, read through the same env chain for
 * the embedder and for `--provider vertex`, so the two cannot disagree about which key a run used.
 * `undefined` when no key file or no project resolves.
 */
export function vertexEvalCredential(
  env: Record<string, string | undefined>
): { readonly serviceAccount: ServiceAccount; readonly project: string } | undefined {
  const saPath = VERTEX_SA_ENV.map((key) => env[key]?.trim()).find((value) => value !== undefined && value.length > 0);
  const sa = loadServiceAccount(saPath);
  if (sa === undefined) return undefined;
  const project = env.GOOGLE_CLOUD_PROJECT ?? (sa as { project_id?: string }).project_id;
  if (project === undefined || project.length === 0) return undefined;
  return { serviceAccount: sa, project };
}

/**
 * The REAL Vertex embedder, from ambient credentials — or `undefined` when none resolve.
 *
 * Deliberately the same model, location and credential chain the product's own composition root uses,
 * so the benchmark arm and the shipping arm are the same retriever rather than two things with the
 * same name.
 */
export function resolveVertexEvalEmbedder(
  env: Record<string, string | undefined> = process.env,
  fallbacks?: EvalEmbedderFallbacks
): BatchMemoryEmbedder | undefined {
  const credential = vertexEvalCredential(env);
  if (credential === undefined) return undefined;
  const { serviceAccount: sa, project } = credential;
  return createVertexEmbedder({
    getToken: createServiceAccountTokenSource(sa),
    project,
    ...(env.OMEGA_MEMORY_EMBEDDING_MODEL !== undefined ? { model: env.OMEGA_MEMORY_EMBEDDING_MODEL } : {}),
    ...(fallbacks !== undefined
      ? {
          onFallback: (reason: string) => {
            fallbacks.count += 1;
            if (fallbacks.reasons.length < 5) fallbacks.reasons.push(reason);
          }
        }
      : {})
  });
}

/**
 * Resolve `--embedder`, REFUSING anything that is not a real setting.
 *
 * Same rule as `--strategy`: a typo must crash rather than silently run an arm that has no embedder
 * while every report row carries the typo's name as if it were one.
 *
 * FOUR settings, and the difference between two of them is the whole point:
 *
 *  - `off`             — the leg is off. Explicitly, even on a process that has a default installed.
 *  - `offline-hashing` — the toy vectorizer above.
 *  - `vertex`          — the real model. THROWS if no credential resolves; never substitutes.
 *  - omitted           — **the product default**. Whatever the store would use with no option set,
 *    which after `memory-embedding-default.ts` is the process's installed embedder (a real Vertex one
 *    when credentials are present) and `undefined` otherwise. The harness used to default to `off`,
 *    which is why every published number describes an arm the product does not run.
 */
export function resolveEvalEmbedder(name: string | undefined, fallbacks?: EvalEmbedderFallbacks): MemoryEmbedder | null | undefined {
  if (name === undefined) {
    return undefined; // defer to the store's default law
  }
  if (name === "off") {
    return null; // explicitly OFF, overriding any installed default
  }
  if (name === "offline-hashing") {
    return createOfflineHashingEmbedder();
  }
  if (name === "vertex") {
    const embedder = resolveVertexEvalEmbedder(process.env, fallbacks);
    if (embedder === undefined) {
      throw new Error(
        `--embedder vertex requires a Vertex service account (${VERTEX_SA_ENV.join(", ")}) and a project ` +
          "(GOOGLE_CLOUD_PROJECT or the SA's project_id). Refusing to substitute the offline vectorizer for a model."
      );
    }
    return embedder;
  }
  throw new Error(`Unknown --embedder "${name}". Expected one of: vertex, offline-hashing, off.`);
}
