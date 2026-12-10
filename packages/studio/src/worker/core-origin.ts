// Worker-private static binding owner. Never resolve a project candidate to discover identity.
import { hardenOmegaEntryPoint, registerKnownSecretValuesSource } from "@omega/core";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadWorkerCoreNamespace, resolveWorkerCoreUrl } from "../module-scope.js";

// Keep the bundle's Core dependency to these named bindings, never a materialized namespace.
export { hardenOmegaEntryPoint };
export type WorkerCoreOrigin =
  | { readonly mode: "native-esm"; readonly url: string }
  | { readonly mode: "embedded-bundle" };

const registered = Symbol("worker-core-registration");
export interface RegisteredWorkerCore {
  readonly [registered]: true;
  readonly namespace: Readonly<Record<string, unknown>> | undefined;
  readonly origin: WorkerCoreOrigin;
}

// The ordinary bundle renames this module to studio-worker.mjs or a shared chunk. Even when
// resolution finds an on-disk checkout core there, it is NOT the worker's inlined core.
// Retain a namespace lazily only after the native-file gate, using the vouched module-scope
// loader. Await module initialization so registerWorkerCore keeps its synchronous contract:
// no caller, including the C5 controls, can observe an unverified native registration.
// These are admission-time checks under the C3-B quiescence assumption, not a later guarantee.
const retained: Pick<RegisteredWorkerCore, "namespace" | "origin"> = await (async () => {
  try {
    if (new URL(import.meta.url).protocol === "file:" &&
        ["core-origin.ts", "core-origin.js", "core-origin.mjs"].includes(path.basename(fileURLToPath(import.meta.url))) &&
        typeof import.meta.resolve === "function") {
      // Node's resolver closure already captures THIS module's parent and active ESM conditions.
      // Passing it avoids both module-scope's different parent and Node's flag-gated second arg.
      const url = resolveWorkerCoreUrl(import.meta.resolve);
      const namespace = await loadWorkerCoreNamespace(url);
      if (namespace !== null && typeof namespace === "object" &&
          (namespace as Readonly<Record<string, unknown>>)["registerKnownSecretValuesSource"] === registerKnownSecretValuesSource) {
        return Object.freeze({
          namespace: namespace as Readonly<Record<string, unknown>>,
          origin: Object.freeze({ mode: "native-esm" as const, url })
        });
      }
    }
  } catch { /* Unsupported resolution, failed import or a foreign binding never authorizes B. */ }
  return Object.freeze({ namespace: undefined, origin: Object.freeze({ mode: "embedded-bundle" as const }) });
})();

export function registerWorkerCore(source: Parameters<typeof registerKnownSecretValuesSource>[0]): {
  readonly core: RegisteredWorkerCore;
  readonly stop: ReturnType<typeof registerKnownSecretValuesSource>;
} {
  // The inlined/static core still receives the source even when there is no project-reachable
  // worker namespace. Native mode retains precisely the namespace verified against this binding.
  const stop = registerKnownSecretValuesSource(source);
  const reference: RegisteredWorkerCore = Object.freeze({ [registered]: true as const, ...retained });
  return Object.freeze({ core: reference, stop });
}
