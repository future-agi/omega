import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { MemoryEmbedder } from "@omega/core";
import { importUserModule } from "@omega/studio";
import { LAYOUT_H_JS_EMBEDDER_REFUSAL, layoutHChildIdentity, layoutHRefusal } from "./layout-h.js";
import type { ServeMemoryStoreOptions } from "./memory-store.js"; import { assertEmbeddingCacheBounds } from "./memory-store-embedding-cache.js";

/** Operator-selected trusted code, using the same importer and boundary as custom HTTP modules. */
export async function readMemoryStoreConfig(
  root: string, options: ServeMemoryStoreOptions | undefined, env: NodeJS.ProcessEnv, layoutH?: boolean
): Promise<ServeMemoryStoreOptions | undefined> {
  const reference = env.OMEGA_STORE_EMBEDDER;
  const cached = withEmbeddingCacheEnv(options, env); if (options?.embedder !== undefined || reference === undefined) return cached;
  if (layoutH ?? (layoutHChildIdentity() || layoutHChildIdentity(env))) throw layoutHRefusal("memory store embedder", LAYOUT_H_JS_EMBEDDER_REFUSAL); // Before any import.
  try {
    const match = /^\.\/([A-Za-z0-9_./-]+\.(?:mjs|cjs|js))#([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(reference);
    if (!match || match[1]!.split("/").some(part => part === "" || part === "." || part === "..")) throw new Error();
    const realRoot = await realpath(root);
    const file = await realpath(path.resolve(realRoot, match[1]!));
    const relative = path.relative(realRoot, file);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !(await stat(file)).isFile()) throw new Error();
    const loaded = await importUserModule(`./${relative.split(path.sep).join("/")}`, realRoot);
    if (!Object.hasOwn(loaded, match[2]!)) throw new Error();
    const exported = loaded[match[2]!];
    if (exported === null || typeof exported !== "object" || Array.isArray(exported)) throw new Error();
    const embedder = exported as Partial<MemoryEmbedder>;
    if (typeof embedder.embed !== "function" ||
      (embedder.embedMany !== undefined && typeof embedder.embedMany !== "function") ||
      (embedder.id !== undefined && (typeof embedder.id !== "string" || embedder.id.length === 0))) throw new Error();
    return { ...cached, embedder: embedder as MemoryEmbedder };
  } catch { throw new Error("Invalid memory store embedder configuration"); }
}

// Declared last so the lines above keep their numbers (docs cite them).
const EMBEDDING_CACHE_ENV_ERROR = "Invalid memory store embedding cache configuration";
const decimalCount = (value: string) => /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;

/**
 * The opt-in document-vector cache from OMEGA_STORE_EMBEDDING_CACHE_ENTRIES and OMEGA_STORE_EMBEDDING_CACHE_BYTES.
 * Neither set returns `options` unchanged. Both are required: one alone, or a value that is not a positive decimal
 * safe integer, stops startup with a fixed message. An explicit `options.embeddingCache` wins over the environment, and
 * its bounds are checked here too, before the server opens its stores.
 */
function withEmbeddingCacheEnv(options: ServeMemoryStoreOptions | undefined, env: NodeJS.ProcessEnv): ServeMemoryStoreOptions | undefined {
  const entries = env.OMEGA_STORE_EMBEDDING_CACHE_ENTRIES, bytes = env.OMEGA_STORE_EMBEDDING_CACHE_BYTES;
  if (options?.embeddingCache !== undefined) { assertEmbeddingCacheBounds(options.embeddingCache); return options; }
  if (entries === undefined && bytes === undefined) return options;
  const maxEntries = entries === undefined ? undefined : decimalCount(entries);
  const maxBytes = bytes === undefined ? undefined : decimalCount(bytes);
  if (maxEntries === undefined || maxBytes === undefined) throw new Error(EMBEDDING_CACHE_ENV_ERROR);
  return { ...options, embeddingCache: { maxEntries, maxBytes } };
}
