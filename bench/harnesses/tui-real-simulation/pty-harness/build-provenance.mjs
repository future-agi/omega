// What build produced this result?
//
// A campaign spawns the `omega` launcher per task, and that launcher resolves workspace packages
// from disk at RUNTIME. A rebuild of any package mid-campaign can therefore silently re-point later
// tasks. The answer is the artifact that changes, so this cannot be repaired by rescoring: the
// runtime tree must be pinned, and every row must carry the identity of the tree that produced it.
//
// The identity binds three things:
//   1. the Git commit and whether its worktree had source changes;
//   2. the complete transitive workspace-package dist closure of @omega/cli; and
//   3. the explicit launcher, when one was supplied.
//
// It never throws. An unreadable Git checkout, manifest, dist, or launcher makes the receipt
// incomplete instead of killing a live campaign. Promotion gates can then reject the incomplete
// identity without losing the attempt evidence.

import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";

/**
 * Required entrypoints used to recognize an Omega runtime tree and as a fail-closed fallback when
 * package-manifest discovery is unavailable. browser-tools-provider is explicitly included because
 * GAIA image/PDF/web tasks can execute it without importing it from the harness process itself.
 */
export const PROVENANCE_TARGETS = [
  "packages/core/dist/index.js",
  "packages/cli/dist/index.js",
  "packages/agent-harness/dist/index.js",
  "packages/browser-tools-provider/dist/index.js",
];

export const GIT_SOURCE_PROVENANCE_KIND = "omega-git-source-provenance/v1";
export const RUNTIME_PACKAGE_CLOSURE_KIND = "omega-runtime-package-closure/v1";
export const BUILD_PROVENANCE_BOUNDARY_KIND = "omega-campaign-build-boundary/v1";
const ROOT_RUNTIME_PACKAGE = "@omega/cli";
const REQUIRED_RUNTIME_PACKAGES = Object.freeze([
  ROOT_RUNTIME_PACKAGE,
  "@omega/browser-tools-provider",
]);
const BUILD_DIGEST_PATTERN = /^[a-f0-9]{16}$/u;
const GIT_COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;

function errorCode(error) {
  return String(error?.code ?? error?.message ?? "unknown").slice(0, 80);
}

function normalizedRoot(root) {
  const absolute = resolve(String(root));
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function runtimeRootFrom(start) {
  let candidate = normalizedRoot(start);
  while (true) {
    try {
      if (
        statSync(resolve(candidate, PROVENANCE_TARGETS[0])).isFile() &&
        statSync(resolve(candidate, "packages/cli/package.json")).isFile()
      ) {
        return candidate;
      }
    } catch {
      // Walk toward the filesystem root until a complete workspace shape is found.
    }
    const parent = dirname(candidate);
    if (parent === candidate) return undefined;
    candidate = parent;
  }
}

/**
 * Which tree to fingerprint: only the canonical compiled CLI that the launcher actually resolves
 * to. Proximity is not execution proof — an arbitrary `repo/bin/omega` wrapper can exec another
 * installation — so regular wrapper scripts deliberately remain unbound.
 */
export function resolveProvenanceRoot(repoRoot, env = process.env) {
  const repository = normalizedRoot(repoRoot);
  const configuredLauncher = String(env?.OMEGA_BIN ?? "").trim();
  const launcher = configuredLauncher.length > 0 ? resolve(configuredLauncher) : undefined;
  if (launcher !== undefined) {
    try {
      const realLauncher = realpathSync(launcher);
      const root = runtimeRootFrom(dirname(realLauncher));
      if (
        root !== undefined &&
        realLauncher === realpathSync(resolve(root, "packages/cli/dist/index.js"))
      ) {
        return { root, pinned: true, launcher, launcherBound: true };
      }
    } catch {
      // An unreadable launcher remains bound below and makes the final receipt incomplete.
    }
  }
  const repositoryRuntimeRoot = runtimeRootFrom(repository);
  if (repositoryRuntimeRoot !== undefined) {
    return {
      root: repositoryRuntimeRoot,
      pinned: false,
      ...(launcher !== undefined ? { launcher, launcherBound: false } : {}),
    };
  }
  return {
    root: repository,
    pinned: false,
    ...(launcher !== undefined ? { launcher, launcherBound: false } : {}),
  };
}

function commandResult(run, root, args) {
  try {
    return run("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    return { status: null, stdout: "", error };
  }
}

/** Git identity for the selected runtime tree. Raw status paths and stderr are never retained. */
export function gitSourceProvenance(root, options = {}) {
  const run = options.run ?? spawnSync;
  const repository = normalizedRoot(root);
  const head = commandResult(run, repository, ["rev-parse", "--verify", "HEAD"]);
  const status = commandResult(run, repository, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  const commit = String(head?.stdout ?? "").trim().toLowerCase();
  const statusLines = String(status?.stdout ?? "")
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
  const complete = head?.status === 0 && status?.status === 0 && GIT_COMMIT.test(commit);
  return {
    kind: GIT_SOURCE_PROVENANCE_KIND,
    commit: complete ? commit : null,
    clean: complete ? statusLines.length === 0 : null,
    dirtyPathCount: complete ? statusLines.length : null,
    complete,
    ...(!complete
      ? {
          reason: errorCode(
            head?.error
            ?? status?.error
            ?? `git-status-${head?.status ?? "unknown"}-${status?.status ?? "unknown"}`,
          ),
        }
      : {}),
  };
}

function sourceProvenanceComplete(source) {
  return source?.kind === GIT_SOURCE_PROVENANCE_KIND
    && source?.complete === true
    && GIT_COMMIT.test(String(source?.commit ?? ""))
    && typeof source?.clean === "boolean"
    && Number.isSafeInteger(source?.dirtyPathCount)
    && source.dirtyPathCount >= 0
    && source.clean === (source.dirtyPathCount === 0);
}

function workspacePackageMap(root) {
  const packagesRoot = resolve(root, "packages");
  const byName = new Map();
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packageRoot = resolve(packagesRoot, entry.name);
    const manifest = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"));
    const name = typeof manifest?.name === "string" ? manifest.name.trim() : "";
    if (name.length === 0) throw new Error("workspace-package-name-missing");
    if (byName.has(name)) throw new Error("workspace-package-name-duplicate");
    byName.set(name, {
      name,
      root: packageRoot,
      relativeRoot: relative(root, packageRoot).split(sep).join("/"),
      manifest,
    });
  }
  return byName;
}

function runtimeDependencies(manifest) {
  return Object.entries({
    ...(manifest?.dependencies ?? {}),
    ...(manifest?.optionalDependencies ?? {}),
    ...(manifest?.peerDependencies ?? {}),
  }).sort(([left], [right]) => left.localeCompare(right));
}

/** Resolve the local package closure whose compiled bytes the CLI can load. */
export function runtimePackageClosure(root) {
  const repository = normalizedRoot(root);
  try {
    const byName = workspacePackageMap(repository);
    if (!byName.has(ROOT_RUNTIME_PACKAGE)) throw new Error("root-package-missing");
    const queue = [ROOT_RUNTIME_PACKAGE];
    const selected = new Map();
    while (queue.length > 0) {
      const name = queue.shift();
      if (selected.has(name)) continue;
      const entry = byName.get(name);
      if (entry === undefined) continue;
      selected.set(name, entry);
      for (const [dependency, requested] of runtimeDependencies(entry.manifest)) {
        if (byName.has(dependency)) {
          if (!selected.has(dependency)) queue.push(dependency);
        } else if (String(requested).startsWith("workspace:")) {
          throw new Error("workspace-runtime-dependency-missing");
        }
      }
    }
    for (const required of REQUIRED_RUNTIME_PACKAGES) {
      if (!selected.has(required)) throw new Error("required-runtime-package-missing");
    }
    const packages = [...selected.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((entry) => ({
        name: entry.name,
        dist: `${entry.relativeRoot}/dist`,
      }));
    return {
      kind: RUNTIME_PACKAGE_CLOSURE_KIND,
      rootPackage: ROOT_RUNTIME_PACKAGE,
      packages,
      complete: true,
    };
  } catch (error) {
    const packages = [...new Set(PROVENANCE_TARGETS.map((target) => dirname(target)))]
      .sort()
      .map((dist) => ({ name: null, dist }));
    return {
      kind: RUNTIME_PACKAGE_CLOSURE_KIND,
      rootPackage: ROOT_RUNTIME_PACKAGE,
      packages,
      complete: false,
      reason: errorCode(error),
    };
  }
}

function regularFiles(root) {
  const files = [];
  const visit = (directory) => {
    const entries = readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = resolve(directory, entry.name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) throw new Error("dist-symlink");
      if (info.isDirectory()) visit(path);
      else if (info.isFile()) files.push({ path, info });
      else throw new Error("dist-non-regular");
    }
  };
  visit(root);
  return files;
}

/** One compact component per package dist; every regular file contributes to its tree digest. */
function fingerprintDist(root, relativeDist) {
  const path = resolve(root, relativeDist);
  try {
    const directory = lstatSync(path);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("dist-not-directory");
    const files = regularFiles(path);
    if (files.length === 0) throw new Error("dist-empty");
    const hash = createHash("sha256");
    let bytes = 0;
    let modifiedMs = directory.mtimeMs;
    for (const file of files) {
      const relativePath = relative(path, file.path).split(sep).join("/");
      const content = readFileSync(file.path);
      hash.update(relativePath).update("\0").update(content).update("\0");
      bytes += content.length;
      modifiedMs = Math.max(modifiedMs, file.info.mtimeMs);
    }
    return {
      path: relativeDist,
      sha256: hash.digest("hex").slice(0, 16),
      bytes,
      files: files.length,
      modified: new Date(modifiedMs).toISOString(),
    };
  } catch (error) {
    return {
      path: relativeDist,
      sha256: "unreadable",
      reason: errorCode(error),
    };
  }
}

function fingerprintFile(root, relativePath) {
  const path = resolve(root, relativePath);
  try {
    // Explicit launchers are commonly root-level symlinks to the built CLI. Follow that link and
    // bind the bytes it actually executes; the selected runtime dist closure separately binds the
    // target tree, so changing either the link target's bytes or any loaded package changes the id.
    const info = statSync(path);
    if (!info.isFile()) throw new Error("launcher-not-regular");
    const bytes = readFileSync(path);
    return {
      path: relativePath,
      sha256: createHash("sha256").update(bytes).digest("hex").slice(0, 16),
      bytes: bytes.length,
      files: 1,
      modified: info.mtime.toISOString(),
    };
  } catch (error) {
    return {
      path: relativePath,
      sha256: "unreadable",
      reason: errorCode(error),
    };
  }
}

/**
 * Fresh build identity at each row boundary. This intentionally remeasures: a process-global cache
 * let a mid-campaign rebuild inherit task 1's digest forever and made later rows falsely uniform.
 */
export function buildProvenance(repoRoot, options = {}) {
  const now = options.now ?? (() => new Date().toISOString());
  const env = options.env ?? process.env;
  const selected = resolveProvenanceRoot(repoRoot, env);
  const closure = runtimePackageClosure(selected.root);
  const components = closure.packages.map(({ dist }) => fingerprintDist(selected.root, dist));
  if (selected.launcher !== undefined) components.push(fingerprintFile("/", selected.launcher));
  const source = (options.gitSource ?? gitSourceProvenance)(selected.root);
  const identity = [
    `source:${source?.commit ?? "unreadable"}:${String(source?.clean)}`,
    `closure:${closure.packages.map(({ name, dist }) => `${name ?? "unknown"}:${dist}`).join(",")}`,
    ...components.map((component) => `${component.path}:${component.sha256}`),
  ];
  const digest = createHash("sha256").update(identity.join("|")).digest("hex").slice(0, 16);
  const complete = sourceProvenanceComplete(source) && closure.complete === true
    && (selected.launcher === undefined || selected.launcherBound === true)
    && components.every((component) => component.sha256 !== "unreadable");
  return {
    kind: "omega-campaign-build-provenance/v1",
    digest,
    root: selected.root,
    pinned: selected.pinned,
    ...(selected.launcher !== undefined ? { launcherBound: selected.launcherBound === true } : {}),
    complete,
    observedAt: now(),
    source,
    runtimePackages: closure,
    components,
  };
}

/**
 * Bind the bytes visible immediately before child spawn to those visible after it settles. A row
 * may name the pre-spawn build only when the post-run measurement is exactly the same build.
 */
export function bindBuildProvenanceBoundary(before, after) {
  const stable = before?.kind === "omega-campaign-build-provenance/v1"
    && after?.kind === "omega-campaign-build-provenance/v1"
    && before?.complete === true
    && after?.complete === true
    && BUILD_DIGEST_PATTERN.test(String(before?.digest ?? ""))
    && before.digest === after.digest
    && before.root === after.root
    && before.pinned === after.pinned
    && before.launcherBound === after.launcherBound;
  return {
    ...before,
    complete: before?.complete === true && stable,
    boundary: {
      kind: BUILD_PROVENANCE_BOUNDARY_KIND,
      stable,
      beforeDigest: BUILD_DIGEST_PATTERN.test(String(before?.digest ?? "")) ? before.digest : null,
      afterDigest: BUILD_DIGEST_PATTERN.test(String(after?.digest ?? "")) ? after.digest : null,
    },
  };
}

/** Backward-compatible no-op for callers/tests that reset the former process-global cache. */
export function resetBuildProvenanceCache() {
  // Deliberately empty: buildProvenance() always remeasures now.
}
