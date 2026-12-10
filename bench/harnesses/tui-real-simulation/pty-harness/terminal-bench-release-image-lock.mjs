import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REAL_TEN_TRIAL_CANDIDATE_IDS } from "./terminal-bench-source-integrity.mjs";

export const TERMINAL_BENCH_RELEASE_IMAGE_LOCK_KIND = "omega-terminal-bench-2-1-release-image-lock/v1";
export const TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256 = "6b65be397cb685fd504d054e0b042b42fca8d958cdff78d83c5ab403c73b5852";
export const TERMINAL_BENCH_RELEASE_IMAGE_LOCK_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "terminal-bench-release-images.lock.json",
);

const REPOSITORY_DIGEST = /^[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/u;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function readNoFollow(path) {
  if (!Number.isInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0) {
    throw new Error("Terminal-Bench release image lock requires O_NOFOLLOW support");
  }
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(descriptor);
    if (!before.isFile()) throw new Error("not a regular file");
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      bytes.length !== after.size
    ) {
      throw new Error("changed while reading");
    }
    return bytes;
  } catch {
    throw new Error("Terminal-Bench release image lock must be a stable non-symlink regular file");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function repository(reference) {
  const withoutDigest = String(reference).split("@")[0];
  const slash = withoutDigest.lastIndexOf("/");
  const colon = withoutDigest.lastIndexOf(":");
  return colon > slash ? withoutDigest.slice(0, colon) : withoutDigest;
}

export function validateTerminalBenchReleaseImageLock(lock) {
  if (
    lock?.kind !== TERMINAL_BENCH_RELEASE_IMAGE_LOCK_KIND ||
    lock?.dataset !== "laude-institute/terminal-bench" ||
    lock?.version !== "2.1" ||
    lock?.taskCount !== REAL_TEN_TRIAL_CANDIDATE_IDS.length ||
    lock?.images === null ||
    typeof lock?.images !== "object" ||
    Array.isArray(lock.images)
  ) {
    throw new Error("Terminal-Bench release image lock header is invalid");
  }
  const ids = Object.keys(lock.images);
  if (
    ids.length !== REAL_TEN_TRIAL_CANDIDATE_IDS.length ||
    ids.some((id, index) => id !== REAL_TEN_TRIAL_CANDIDATE_IDS[index])
  ) {
    throw new Error("Terminal-Bench release image lock must contain the exact ordered ten-task map");
  }
  for (const id of ids) {
    const image = lock.images[id];
    if (
      typeof image?.reference !== "string" ||
      image.reference.length === 0 ||
      !REPOSITORY_DIGEST.test(String(image?.repositoryDigest ?? "")) ||
      repository(image.reference) !== image.repositoryDigest.split("@")[0]
    ) {
      throw new Error(`Terminal-Bench release image lock entry is invalid: ${id}`);
    }
  }
  return lock;
}

export function loadTerminalBenchReleaseImageLock() {
  const bytes = readNoFollow(TERMINAL_BENCH_RELEASE_IMAGE_LOCK_PATH);
  const digest = sha256(bytes);
  if (digest !== TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256) {
    throw new Error("Terminal-Bench release image lock does not match its pinned full-file SHA-256");
  }
  let lock;
  try {
    lock = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Terminal-Bench release image lock is not readable JSON");
  }
  return { lock: validateTerminalBenchReleaseImageLock(lock), bytes, sha256: digest };
}

export function bindTerminalBenchReleaseImages(tasks, lock) {
  if (!Array.isArray(tasks) || tasks.length !== REAL_TEN_TRIAL_CANDIDATE_IDS.length) {
    throw new Error("Terminal-Bench release image binding requires the exact ten canonical tasks");
  }
  return tasks.map((task, index) => {
    const sourceTaskId = REAL_TEN_TRIAL_CANDIDATE_IDS[index];
    const locked = lock.images[sourceTaskId];
    if (
      task?.terminalBench?.taskName !== sourceTaskId ||
      task?.terminalBench?.dockerImage !== locked.reference
    ) {
      throw new Error(`Terminal-Bench task tag does not match the committed release image lock: ${sourceTaskId}`);
    }
    return {
      ...task,
      terminalBench: {
        ...task.terminalBench,
        releaseImageRepositoryDigest: locked.repositoryDigest,
      },
    };
  });
}

function resolveDocker(env = process.env) {
  const explicit = String(env.TUI_SIM_RELEASE_DOCKER_BIN ?? "").trim();
  if (explicit.length > 0) {
    if (!isAbsolute(explicit)) throw new Error("TUI_SIM_RELEASE_DOCKER_BIN must be absolute");
    return realpathSync(explicit);
  }
  for (const entry of String(env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    try {
      return realpathSync(resolve(entry, "docker"));
    } catch {
      // Try the next absolute PATH entry.
    }
  }
  throw new Error("could not resolve Docker for release-image maintenance");
}

function remoteDigest(docker, reference) {
  const result = spawnSync(docker, ["buildx", "imagetools", "inspect", reference], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error !== undefined) {
    throw new Error(`remote image inspection failed for ${reference}`);
  }
  const digest = /^Digest:\s*(sha256:[a-f0-9]{64})\s*$/mu.exec(String(result.stdout ?? ""))?.[1];
  if (digest === undefined) throw new Error(`remote image inspection returned no manifest digest for ${reference}`);
  return `${repository(reference)}@${digest}`;
}

export function verifyTerminalBenchReleaseImageLockRemote(options = {}) {
  const { lock, sha256: lockSha256 } = loadTerminalBenchReleaseImageLock();
  const docker = options.docker ?? resolveDocker(options.env);
  const observed = {};
  for (const id of REAL_TEN_TRIAL_CANDIDATE_IDS) {
    const entry = lock.images[id];
    const repositoryDigest = remoteDigest(docker, entry.reference);
    observed[id] = { reference: entry.reference, repositoryDigest };
    if (repositoryDigest !== entry.repositoryDigest) {
      throw new Error(`remote tag digest differs from the committed release image lock: ${id}`);
    }
  }
  return {
    kind: "omega-terminal-bench-release-image-lock-remote-verification/v1",
    verified: true,
    trustUse: "maintenance-only-not-campaign-input",
    docker: basename(docker),
    lockSha256,
    images: observed,
  };
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const command = process.argv[2] ?? "--check";
    if (command === "--check") {
      const value = loadTerminalBenchReleaseImageLock();
      console.log(JSON.stringify({
        kind: value.lock.kind,
        valid: true,
        taskCount: value.lock.taskCount,
        lockSha256: value.sha256,
      }, null, 2));
    } else if (command === "--verify-remote") {
      console.log(JSON.stringify(verifyTerminalBenchReleaseImageLockRemote(), null, 2));
    } else {
      throw new Error("usage: node terminal-bench-release-image-lock.mjs [--check|--verify-remote]");
    }
  } catch (error) {
    console.error(`Terminal-Bench release image lock failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
