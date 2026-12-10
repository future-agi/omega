import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { MemoryEmbedder } from "@omega/core";
import { importUserModule } from "@omega/studio";
import { LAYOUT_H_JS_EMBEDDER_REFUSAL, layoutHChildIdentity, layoutHRefusal } from "./layout-h.js";
import type { ServeMemoryStoreOptions } from "./memory-store.js";

/** Operator-selected trusted code, using the same importer and boundary as custom HTTP modules. */
export async function readMemoryStoreConfig(
  root: string, options: ServeMemoryStoreOptions | undefined, env: NodeJS.ProcessEnv, layoutH?: boolean
): Promise<ServeMemoryStoreOptions | undefined> {
  const reference = env.OMEGA_STORE_EMBEDDER;
  if (options?.embedder !== undefined || reference === undefined) return options;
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
    return { ...options, embedder: embedder as MemoryEmbedder };
  } catch { throw new Error("Invalid memory store embedder configuration"); }
}
