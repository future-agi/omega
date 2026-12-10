/**
 * THE OPTIONAL-DEP BACKEND CLASS — how a store that CANNOT be zero-dep is allowed to exist here.
 *
 * `@omega/core` ships with `dependencies` empty, and every backend kitted before this one honours
 * that by reaching its server over a wire this repository already had: HTTP, RESP2, the PostgreSQL
 * wire, CQL, `OP_MSG`. Three stores the field's two defaults actually run on cannot be reached that
 * way at any price — LanceDB, Kuzu and FAISS are native libraries with no network surface. LanceDB
 * was REFUSED on 2026-08-08 for exactly this reason, and the refusal priced a *zero-dep* driver
 * ("no pure-JS writer exists; a zero-dep writer ~5-10k lines against a moving spec"). It did not
 * price an *optional-dep* one, because the class did not exist. This module is the class.
 *
 * ## The four rules, and what each one is defending
 *
 * 1. **The npm package is never a dependency.** Nothing lands in `dependencies` (and no package.json
 *    declares it as a peer either), so installing `@omega/memory` or `@omega/core` pulls none of these
 *    native packages. The zero-HARD-deps rule is untouched; what changes is that a user who WANTS one
 *    of these stores has a supported way to say so: install the package the error names.
 * 2. **The package is loaded by dynamic import at construction**, never at module load, so importing
 *    the barrel costs nothing on a runtime where the package is absent — the same discipline
 *    `SqliteVectorMemoryStore` uses for `node:sqlite`.
 * 3. **An absent package throws a NAMED, actionable error and NEVER falls back silently.** This is
 *    the rule with the sharpest edge and it is worth saying why. A silent fallback here would be
 *    indistinguishable, from the caller's side, from the store working: their records would go
 *    somewhere else, their vectors would be recomputed by something else, and the first evidence
 *    would be a retrieval quality regression nobody could attribute. So the failure is loud, it
 *    names the exact `npm install` line, and it is its own error type so a caller can catch THIS
 *    and not a typo.
 * 4. **The same conformance kit certifies it.** No parallel, weaker bar. What differs is only the
 *    EVIDENCE CLASS the result is reported under — see below.
 *
 * ## OPTIONAL-DEP KIT-PASS is a distinct verdict class and is never blended
 *
 * The kit's own vocabulary (`PASS` / `PASS-BASE-ONLY` / `FAIL`) is deliberately NOT extended by this
 * module, and the reason is a precedent rather than a preference: `KIT-PASS(FAKE)` — the SaaS class
 * — is not in the kit's vocabulary either. It is carried by the subject NAME (`pinecone-fake`), by a
 * comment block in the kit runner, and by the label every published table prints. The kit measures
 * whether a store is indistinguishable from the reference; it does not, and should not, know how the
 * store's dependencies were acquired. That is a property of how the SUBJECT was constructed, which
 * the runner knows and the kit does not.
 *
 * So this class follows the identical mechanism — subject names carry an `-optdep` suffix, the
 * runner carries the defining comment, and every table prints **OPTIONAL-DEP KIT-PASS**:
 *
 *  - **KIT-PASS** (daemon-proven) — a real server answered a reachability probe and the driver met
 *    the full bar against it. The strongest cell this program issues.
 *  - **OPTIONAL-DEP KIT-PASS** — a real ENGINE ran, in-process, and the driver met the full bar
 *    against it. Strictly stronger than (FAKE): nothing about the engine is transcribed or assumed.
 *    Strictly weaker than daemon-proven in exactly one respect, which is not about evidence quality
 *    but about deployability: **the user must install a native package for this cell to be reachable
 *    at all**, and on a platform with no prebuilt binary for it, they cannot.
 *  - **KIT-PASS(FAKE)** — no engine ran; request/response shapes were transcribed from a published
 *    reference. Weakest, and labelled everywhere.
 *
 * A reader handed the three numbers added together learns nothing true, which is why they are never
 * added together.
 */

/** Why the optional package could not be used. The distinction is load-bearing for NATIVE packages:
 * `absent` means nothing is installed, while `unloadable` means the package IS installed but its
 * binary would not load here — the usual cause being no prebuilt binary for this platform/arch, a
 * failure a user cannot fix by installing harder. The remedies differ, so the diagnosis differs. */
export type MemoryStoreOptionalDependencyReason = "absent" | "unloadable";

/**
 * The named, actionable failure a store throws when its optional package is not usable. It carries
 * the exact install line rather than describing one, because the whole point of this error is that
 * the person reading it can fix it without reading any documentation.
 */
export class MemoryStoreOptionalDependencyError extends Error {
  readonly name = "MemoryStoreOptionalDependencyError";
  /** The store that needed it, e.g. `LanceDbMemoryStore`. */
  readonly store: string;
  /** The npm package name, e.g. `@lancedb/lancedb`. */
  readonly packageName: string;
  /** The version this program CERTIFIED against the conformance kit. */
  readonly certifiedVersion: string;
  /** The literal command to run. */
  readonly installCommand: string;
  readonly reason: MemoryStoreOptionalDependencyReason;

  constructor(spec: MemoryStoreOptionalDependency, reason: MemoryStoreOptionalDependencyReason, cause?: unknown) {
    const install = optionalDependencyInstallCommand(spec);
    const detail = cause instanceof Error ? cause.message : cause === undefined ? "" : String(cause);
    super(
      reason === "absent"
        ? `${spec.store} requires the optional package ${spec.packageName}, which is not installed. ` +
            `It is an OPTIONAL dependency of @omega/memory, which does not install it: nothing is installed by default, and this store ` +
            `refuses to fall back to another backend rather than silently store your records somewhere else. ` +
            `Install it with:\n\n    ${install}\n\n` +
            `Certified against ${spec.packageName}@${spec.certifiedVersion} by the memory-store conformance kit.` +
            (detail === "" ? "" : `\nUnderlying import error: ${detail}`)
        : `${spec.store} found the optional package ${spec.packageName} but could not load it. For a native ` +
            `package this usually means no prebuilt binary is published for this platform/architecture ` +
            `(${process.platform}/${process.arch}, Node ${process.version}), which reinstalling does not fix. ` +
            `Verify with:\n\n    ${install}\n\n` +
            `Certified against ${spec.packageName}@${spec.certifiedVersion} by the memory-store conformance kit.` +
            (detail === "" ? "" : `\nUnderlying load error: ${detail}`),
      cause === undefined ? undefined : { cause }
    );
    this.store = spec.store;
    this.packageName = spec.packageName;
    this.certifiedVersion = spec.certifiedVersion;
    this.installCommand = install;
    this.reason = reason;
  }
}

/** What a store declares about the package it optionally needs. */
export interface MemoryStoreOptionalDependency {
  /** The class name, used in the error so the message names the caller's own store. */
  readonly store: string;
  readonly packageName: string;
  /** The version the conformance kit certified. Pinned in the results page, printed in the error. */
  readonly certifiedVersion: string;
}

/** The literal line a user runs. Pinned to the certified version on purpose: an optional dependency
 * whose version floats is an optional dependency whose conformance evidence floats with it. */
export function optionalDependencyInstallCommand(spec: MemoryStoreOptionalDependency): string {
  return `npm install ${spec.packageName}@${spec.certifiedVersion}`;
}

/** A loader the caller may inject INSTEAD of the real dynamic import. This is the same seam every
 * other driver in this program exposes for its transport (`fetch`, a database handle, a REST
 * client): it lets a test drive the real engine from a location the repository does not depend on,
 * and it lets a host with its own module resolution supply the package its own way. Omitted, the
 * store performs the real `import(packageName)` — which is the path production takes. */
export type MemoryStoreOptionalModuleLoader = () => Promise<unknown>;

/** True when the failure is Node telling us the package simply is not there. Everything else — a
 * missing `.node` binary, an ABI mismatch, a broken postinstall — is a DIFFERENT diagnosis and gets
 * a different message, because "run npm install" is not the remedy for any of them. */
function isModuleNotFound(error: unknown, packageName: string): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") {
    return false;
  }
  // A missing TRANSITIVE module reports the same code; only treat it as absent when the package we
  // asked for is the one Node could not find, or the error names no module at all.
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(packageName) || !message.includes("Cannot find");
}

/**
 * Load an optional package, or throw {@link MemoryStoreOptionalDependencyError}.
 *
 * The dynamic import is built through a variable so bundlers do not attempt to resolve it
 * statically — a bundler that inlines this would turn an optional dependency back into a hard one,
 * which is the entire property this class exists to protect.
 */
export async function loadMemoryStoreOptionalDependency(
  spec: MemoryStoreOptionalDependency,
  loader?: MemoryStoreOptionalModuleLoader
): Promise<unknown> {
  const load = loader ?? (async () => import(/* @vite-ignore */ spec.packageName));
  let loaded: unknown;
  try {
    loaded = await load();
  } catch (error) {
    throw new MemoryStoreOptionalDependencyError(spec, isModuleNotFound(error, spec.packageName) ? "absent" : "unloadable", error);
  }
  if (loaded === undefined || loaded === null) {
    throw new MemoryStoreOptionalDependencyError(spec, "unloadable", new Error("the module resolved to nothing"));
  }
  return loaded;
}

/** Take the named exports off a loaded module whether it is ESM, CJS-with-`default`, or a CJS
 * namespace. All three of the packages in this class are published differently from one another, and
 * getting this wrong produces `X is not a constructor` rather than anything actionable. */
export function optionalDependencyNamespace(loaded: unknown): Record<string, unknown> {
  const module = loaded as Record<string, unknown>;
  const fallback = module["default"];
  if (fallback !== undefined && fallback !== null && typeof fallback === "object") {
    // Prefer the namespace that actually carries exports: an ESM wrapper around a CJS addon puts
    // them on `default`, while a true ESM package puts them at the top level.
    return { ...(fallback as Record<string, unknown>), ...module };
  }
  return module;
}

/** Pull one required export, with an error that names what was missing and what WAS there — the
 * shape mismatch a version bump produces, diagnosed at the boundary instead of three frames in. */
export function requireOptionalExport<T>(
  spec: MemoryStoreOptionalDependency,
  namespace: Record<string, unknown>,
  exportName: string
): T {
  const value = namespace[exportName];
  if (value === undefined || value === null) {
    const available = Object.keys(namespace).slice(0, 12).join(", ");
    throw new MemoryStoreOptionalDependencyError(
      spec,
      "unloadable",
      new Error(`${spec.packageName} exports no ${exportName}. Exports seen: ${available || "(none)"}`)
    );
  }
  return value as T;
}
