import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const localOmega = resolve(here, "../../../../node_modules/.bin/omega");
const repoOmega = resolve(here, "../../../../packages/cli/dist/index.js");
export const TERMINAL_BENCH_RELEASE_GATE_ENV = "TUI_SIM_TERMINAL_BENCH_RELEASE_GATE";
export const TERMINAL_BENCH_RELEASE_LAUNCHER_SHA256_ENV = "TUI_SIM_RELEASE_OMEGA_BIN_SHA256";
export const TERMINAL_BENCH_RELEASE_NODE_BIN_ENV = "TUI_SIM_RELEASE_NODE_BIN";
export const TERMINAL_BENCH_RELEASE_NODE_SHA256_ENV = "TUI_SIM_RELEASE_NODE_BIN_SHA256";
const SHA256_HEX = /^[a-f0-9]{64}$/u;

function isExecutable(path, access = accessSync) {
  try {
    access(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isJavaScriptEntrypoint(path) {
  try {
    return isAbsolute(path) && /\.(?:c|m)?js$/u.test(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function readNoFollow(path) {
  if (!Number.isInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0) {
    throw new Error("O_NOFOLLOW unavailable");
  }
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(descriptor);
    if (!before.isFile()) throw new Error("not regular");
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || bytes.length !== after.size) {
      throw new Error("changed while reading");
    }
    return bytes;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function terminalBenchReleaseGateEnabled(env = process.env) {
  return String(env[TERMINAL_BENCH_RELEASE_GATE_ENV] ?? "").trim() === "1";
}

/**
 * The release gate launches the compiled repository CLI through the current
 * Node executable. A JS artifact need not have an executable bit, but it must
 * be an absolute, non-symlink regular file with the gate-attested digest.
 */
export function resolveTerminalBenchReleaseLauncher(env = process.env, options = {}) {
  const launcher = String(env.OMEGA_BIN ?? "").trim();
  const expectedSha256 = String(env[TERMINAL_BENCH_RELEASE_LAUNCHER_SHA256_ENV] ?? "").trim();
  if (launcher.length === 0) {
    throw new Error("Terminal-Bench release mode requires a gate-attested absolute OMEGA_BIN launcher");
  }
  if (!isAbsolute(launcher) || resolve(launcher) !== launcher) {
    throw new Error("Terminal-Bench release mode rejects PATH, relative, and local-shim OMEGA_BIN launchers");
  }
  if (!SHA256_HEX.test(expectedSha256)) {
    throw new Error("Terminal-Bench release mode requires the gate-attested OMEGA_BIN SHA-256");
  }
  try {
    const info = (options.lstat ?? lstatSync)(launcher);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error("not a regular file");
    }
    const bytes = options.readFile === undefined ? readNoFollow(launcher) : options.readFile(launcher);
    if (sha256Hex(bytes) !== expectedSha256) {
      throw new Error("hash mismatch");
    }
  } catch {
    throw new Error("Terminal-Bench release mode refuses an altered or non-regular OMEGA_BIN launcher");
  }
  return launcher;
}

export function resolveOmegaBin(env = process.env, options = {}) {
  if (terminalBenchReleaseGateEnabled(env)) {
    return resolveTerminalBenchReleaseLauncher(env, options);
  }
  const explicit = String(env.OMEGA_BIN ?? "").trim();
  const canExecute = options.isExecutable ?? isExecutable;
  if (explicit.length > 0) {
    if (!canExecute(explicit) && !isJavaScriptEntrypoint(explicit)) {
      throw new Error(`OMEGA_BIN is not executable: ${explicit}`);
    }
    return explicit;
  }

  for (const candidate of [options.localOmega ?? localOmega, options.repoOmega ?? repoOmega]) {
    if (canExecute(candidate) || isJavaScriptEntrypoint(candidate)) return candidate;
  }
  return "omega";
}

export function resolveOmegaLaunch(env = process.env, options = {}) {
  const launcher = resolveOmegaBin(env, options);
  if (terminalBenchReleaseGateEnabled(env)) {
    const nodePath = String(env[TERMINAL_BENCH_RELEASE_NODE_BIN_ENV] ?? "").trim();
    const expectedNodeSha256 = String(env[TERMINAL_BENCH_RELEASE_NODE_SHA256_ENV] ?? "").trim();
    const executingNodePath = options.nodePath ?? process.execPath;
    if (
      !isAbsolute(nodePath) ||
      resolve(nodePath) !== nodePath ||
      nodePath !== executingNodePath ||
      !SHA256_HEX.test(expectedNodeSha256) ||
      sha256Hex(readNoFollow(nodePath)) !== expectedNodeSha256
    ) {
      throw new Error("Terminal-Bench release mode refuses an altered Node executable");
    }
    return {
      executable: nodePath,
      argsPrefix: [launcher],
      launcher,
    };
  }
  if (isJavaScriptEntrypoint(launcher)) {
    return {
      executable: options.nodePath ?? process.execPath,
      argsPrefix: [launcher],
      launcher,
    };
  }
  return { executable: launcher, argsPrefix: [], launcher };
}
