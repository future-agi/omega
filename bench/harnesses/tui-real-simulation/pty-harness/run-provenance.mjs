import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path";

export const RUN_PROVENANCE_KIND = "omega-tui-real-simulation-run-provenance/v1";

const GIT_MAX_BUFFER_BYTES = 512 * 1024 * 1024;
const STABLE_HARNESS_FILES = new Set([
  "model-sandbox.Dockerfile",
  "package-lock.json",
  "package.json",
]);

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function byteContentIdentity(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ""));
  return deepFreeze({
    sizeBytes: bytes.byteLength,
    sha256: sha256(bytes),
  });
}

function isoTimestamp(value, name) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError(`${name} must be a valid timestamp`);
  return date.toISOString();
}

function regularFileIdentity(path) {
  const resolvedPath = realpathSync(resolve(path));
  if (!statSync(resolvedPath).isFile()) throw new TypeError("provenance input must be a regular file");
  const bytes = readFileSync(resolvedPath);
  return {
    path: resolvedPath,
    sizeBytes: bytes.byteLength,
    sha256: sha256(bytes),
  };
}

function isStableHarnessSource(name) {
  return (name.endsWith(".mjs") && !name.endsWith(".test.mjs")) || STABLE_HARNESS_FILES.has(name);
}

export function stableHarnessSourcePaths(harnessDir) {
  const root = realpathSync(resolve(harnessDir));
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isStableHarnessSource(entry.name))
    .map((entry) => resolve(root, entry.name))
    .sort((left, right) => (left < right ? -1 : (left > right ? 1 : 0)));
}

export function harnessSourceIdentity(harnessDir) {
  const root = realpathSync(resolve(harnessDir));
  const sourcePaths = stableHarnessSourcePaths(root);
  if (sourcePaths.length === 0) throw new Error("no stable harness source files found");

  const hash = createHash("sha256");
  for (const sourcePath of sourcePaths) {
    const name = relative(root, sourcePath).split(sep).join("/");
    const bytes = readFileSync(sourcePath);
    hash.update(`${Buffer.byteLength(name)}\0${name}\0${bytes.byteLength}\0`, "utf8");
    hash.update(bytes);
  }
  return deepFreeze({
    sourceFileCount: sourcePaths.length,
    sha256: hash.digest("hex"),
  });
}

function runGit(repoDir, args) {
  const env = {
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    LANG: "C",
    LC_ALL: "C",
  };
  for (const key of ["PATH", "SystemRoot", "SYSTEMROOT"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const result = spawnSync("git", [
    "-C",
    repoDir,
    "--no-pager",
    "-c",
    "color.ui=false",
    "-c",
    "core.quotePath=true",
    ...args,
  ], {
    encoding: null,
    env,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error("unable to capture Git run provenance");
  }
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
}

export function gitRepositoryIdentity(repoDir) {
  const rootOutput = runGit(resolve(repoDir), ["rev-parse", "--show-toplevel"]);
  const root = realpathSync(rootOutput.toString("utf8").trim());
  const head = runGit(root, ["rev-parse", "--verify", "HEAD^{commit}"]).toString("utf8").trim();
  if (!/^[0-9a-f]{40,64}$/u.test(head)) throw new Error("Git HEAD is not a commit hash");

  const trackedDiff = runGit(root, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--no-indent-heuristic",
    "--diff-algorithm=myers",
    "--unified=3",
    "--inter-hunk-context=0",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--submodule=short",
    "--ignore-submodules=none",
    "--binary",
    "--full-index",
    head,
    "--",
  ]);
  const status = runGit(root, [
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
    "--ignore-submodules=none",
    "-z",
  ]);

  return deepFreeze({
    head,
    dirty: trackedDiff.byteLength > 0 || status.byteLength > 0,
    trackedDiffSha256: sha256(trackedDiff),
  });
}

function inspectOmegaCandidate(candidate, requireExecutable) {
  try {
    const resolvedPath = realpathSync(candidate);
    const stat = statSync(resolvedPath);
    if (!stat.isFile()) return { resolvedPath, regularFile: false };
    if (requireExecutable) accessSync(resolvedPath, constants.X_OK);
    const bytes = readFileSync(resolvedPath);
    return {
      resolvedPath,
      regularFile: true,
      sizeBytes: bytes.byteLength,
      sha256: sha256(bytes),
    };
  } catch {
    return undefined;
  }
}

export function omegaBinaryIdentity(command, options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const requested = String(command ?? "");
  if (requested.length === 0) return deepFreeze({ resolvedPath: null, regularFile: false });

  const explicitPath = isAbsolute(requested) || requested.includes("/") || requested.includes("\\");
  if (explicitPath) {
    const candidate = resolve(cwd, requested);
    return deepFreeze(inspectOmegaCandidate(candidate, false) ?? {
      resolvedPath: candidate,
      regularFile: false,
    });
  }

  const pathValue = String(options.pathValue ?? process.env.PATH ?? "");
  for (const entry of pathValue.split(delimiter)) {
    const base = entry.length === 0 ? cwd : (isAbsolute(entry) ? entry : resolve(cwd, entry));
    const identity = inspectOmegaCandidate(resolve(base, requested), true);
    if (identity?.regularFile === true) return deepFreeze(identity);
  }
  return deepFreeze({ resolvedPath: null, regularFile: false });
}

export function captureRunProvenance({
  corpusPath,
  repoDir,
  harnessDir,
  omegaCommand,
  startedAt = new Date(),
}) {
  return deepFreeze({
    kind: RUN_PROVENANCE_KIND,
    startedAt: isoTimestamp(startedAt, "startedAt"),
    corpus: regularFileIdentity(corpusPath),
    repository: gitRepositoryIdentity(repoDir),
    harness: harnessSourceIdentity(harnessDir),
    omegaBinary: omegaBinaryIdentity(omegaCommand, { cwd: repoDir }),
  });
}

export function completeRunProvenance(provenance, completedAt = new Date()) {
  if (provenance?.kind !== RUN_PROVENANCE_KIND) throw new TypeError("invalid run provenance");
  if (Object.hasOwn(provenance, "completedAt")) throw new TypeError("run provenance is already complete");
  const timestamp = isoTimestamp(completedAt, "completedAt");
  if (Date.parse(timestamp) < Date.parse(provenance.startedAt)) {
    throw new RangeError("completedAt cannot precede startedAt");
  }
  return deepFreeze({ ...provenance, completedAt: timestamp });
}
