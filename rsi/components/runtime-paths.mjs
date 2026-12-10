// runtime-paths — shared path resolution for RSI runtimes launched from matrix worktrees.
//
// Population worktrees may intentionally omit build-only root files and dist artifacts.
// Resolve core dist once here so launchers do not grow one-off path fallbacks.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export function resolveOmegaCoreDist({ env = process.env, liveRepo, coreRoot, exists = existsSync } = {}) {
  if (env && env.OMEGA_CORE_DIST) return String(env.OMEGA_CORE_DIST);
  const local = resolve(String(liveRepo || "."), "packages/core/dist/index.js");
  if (liveRepo && exists(local)) return local;
  return resolve(String(coreRoot || "."), "omega/packages/core/dist/index.js");
}

/**
 * Resolve the portable host layout shared by active RSI launchers and adapters.
 * Every path is explicit-env overridable; defaults are derived from this checkout.
 */
export function resolveRuntimeLayout({
  env = process.env,
  liveRepo,
  coreRoot,
  home = homedir(),
  exists = existsSync,
} = {}) {
  const repoRoot = resolve(String(liveRepo || env?.OMEGA_LIVE_REPO || env?.OMEGA_REPO_ROOT || DEFAULT_REPO_ROOT));
  const workspaceRoot = resolve(String(coreRoot || env?.OMEGA_CORE_ROOT || dirname(repoRoot)));
  const contextRoot = resolve(String(env?.OMEGA_CTX || env?.OMEGA_CONTEXT_ROOT || resolve(workspaceRoot, "omega_ctx")));
  const runtimeRoot = resolve(String(env?.OMEGA_RSI_RUNTIME_ROOT || resolve(repoRoot, "rsi/runtime")));
  const runsRoot = resolve(String(env?.OMEGA_RSI_RUNS_ROOT || runtimeRoot));
  const stateRoot = resolve(String(env?.OMEGA_RSI_STATE_ROOT || contextRoot));
  const python = String(env?.OMEGA_PYTHON || "python3");
  const playwrightRoot = resolve(String(env?.OMEGA_PW_ROOT || resolve(contextRoot, "pw-iso")));
  const dockerHost = String(env?.DOCKER_HOST || `unix://${resolve(String(home || ""), ".colima/default/docker.sock")}`);
  return {
    protocol: "omega-runtime-layout/v1",
    repoRoot,
    workspaceRoot,
    contextRoot,
    runtimeRoot,
    runsRoot,
    stateRoot,
    python: exists(python) ? python : (env?.OMEGA_PYTHON ? python : "python3"),
    playwrightRoot,
    dockerHost,
    coreDist: resolveOmegaCoreDist({ env, liveRepo: repoRoot, coreRoot: workspaceRoot, exists }),
  };
}

export function runtimePathResolutionSummary({ env = process.env, liveRepo, coreRoot, resolvedCoreDist = "", exists = existsSync } = {}) {
  const local = resolve(String(liveRepo || "."), "packages/core/dist/index.js");
  const expected = resolveOmegaCoreDist({ env, liveRepo, coreRoot, exists });
  let source = "canonical-core";
  if (env && env.OMEGA_CORE_DIST) source = "env";
  else if (liveRepo && exists(local)) source = "live-repo";
  return {
    protocol: "omega-runtime-paths/v0",
    source,
    coreDist: String(resolvedCoreDist || expected),
    expectedCoreDist: expected,
    liveRepo: String(liveRepo || ""),
    coreRoot: String(coreRoot || ""),
    localCandidate: local,
    matched: String(resolvedCoreDist || expected) === expected,
  };
}

export function runRuntimePathsSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  ok("env override wins", resolveOmegaCoreDist({ env: { OMEGA_CORE_DIST: "/override/core.js" }, liveRepo: "/repo", coreRoot: "/core", exists: () => true }) === "/override/core.js");

  const local = resolve("/repo", "packages/core/dist/index.js");
  ok("local built checkout wins when present", resolveOmegaCoreDist({ env: {}, liveRepo: "/repo", coreRoot: "/core", exists: (p) => p === local }) === local);

  const canonical = resolve("/core", "omega/packages/core/dist/index.js");
  ok("missing worktree dist falls back to canonical omega dist", resolveOmegaCoreDist({ env: {}, liveRepo: "/repo", coreRoot: "/core", exists: () => false }) === canonical);
  ok("summary reports env source and match", (() => {
    const s = runtimePathResolutionSummary({ env: { OMEGA_CORE_DIST: "/override/core.js" }, liveRepo: "/repo", coreRoot: "/core", resolvedCoreDist: "/override/core.js", exists: () => true });
    return s.source === "env" && s.matched === true && s.coreDist === "/override/core.js";
  })());
  ok("summary reports canonical fallback", (() => {
    const s = runtimePathResolutionSummary({ env: {}, liveRepo: "/repo", coreRoot: "/core", exists: () => false });
    return s.source === "canonical-core" && s.expectedCoreDist === canonical && s.matched === true;
  })());
  ok("runtime layout derives checkout and context roots", (() => {
    const layout = resolveRuntimeLayout({
      env: {},
      liveRepo: "/workspace/omega",
      coreRoot: "/workspace",
      home: "/home/test",
      exists: () => false,
    });
    return layout.repoRoot === "/workspace/omega" &&
      layout.contextRoot === "/workspace/omega_ctx" &&
      layout.runtimeRoot === "/workspace/omega/rsi/runtime" &&
      layout.python === "python3" &&
      layout.dockerHost === "unix:///home/test/.colima/default/docker.sock";
  })());
  ok("runtime layout honors explicit roots and tools", (() => {
    const layout = resolveRuntimeLayout({
      env: {
        OMEGA_CTX: "/state/context",
        OMEGA_RSI_RUNTIME_ROOT: "/state/runtime",
        OMEGA_RSI_RUNS_ROOT: "/state/runs",
        OMEGA_RSI_STATE_ROOT: "/state/shared",
        OMEGA_PYTHON: "/tools/python",
        OMEGA_PW_ROOT: "/tools/pw",
        DOCKER_HOST: "unix:///docker.sock",
        OMEGA_CORE_DIST: "/build/core.js",
      },
      liveRepo: "/workspace/omega",
      coreRoot: "/workspace",
      exists: () => true,
    });
    return layout.contextRoot === "/state/context" &&
      layout.runtimeRoot === "/state/runtime" &&
      layout.runsRoot === "/state/runs" &&
      layout.stateRoot === "/state/shared" &&
      layout.python === "/tools/python" &&
      layout.playwrightRoot === "/tools/pw" &&
      layout.dockerHost === "unix:///docker.sock" &&
      layout.coreDist === "/build/core.js";
  })());

  console.log("[runtime-paths-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runRuntimePathsSelftest() ? 0 : 1;
}
