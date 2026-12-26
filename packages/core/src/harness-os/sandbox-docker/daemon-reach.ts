/**
 * @module harness-os/sandbox-docker/daemon-reach
 *
 * Reaching the container daemon: whether a runtime CLI call ever did, and one question asked over the daemon's own socket
 * without the CLI. Both the runtime probe and the container helpers ask the first, so it lives in a module that neither of
 * them needs to load at run time.
 */
import http from "node:http";
import path from "node:path";
import { containerRuntimeFromExecutable } from "../../container-runtime.js";
import { ownField, regExpTest } from "../../own-fields.js";
import type { RunContainerResult } from "./container-exec.js";

/**
 * Whether one runtime CLI call shows the connection to the daemon was NEVER made: the CLI could not spawn, or its
 * stderr says it could not connect ("cannot connect to the docker daemon", "failed to connect to the docker api", a
 * `dial unix` socket with no such file, or a refused connection). A timeout, a clean exit, an input/output error, a bare
 * "error during connect" and any "error response from daemon" (the daemon answered) are not.
 */
export function isDaemonNeverReached(
  result: Pick<RunContainerResult, "exitCode" | "stderr" | "timedOut" | "spawnFailed">
): boolean {
  if (result.spawnFailed) return true;
  if (result.timedOut || result.exitCode === 0) return false;
  const stderr = result.stderr.toLowerCase();
  if (stderr.includes("error response from daemon")) return false;
  return (
    stderr.includes("cannot connect to the docker daemon") ||
    stderr.includes("failed to connect to the docker api") ||
    (stderr.includes("dial unix") && stderr.includes("connect: no such file or directory")) ||
    stderr.includes("connect: connection refused")
  );
}

/*
 * `docker ps -aq --no-trunc --filter label=…` without starting the CLI: the same question to the same daemon. The end of a
 * workspace asks it twice to prove that no container is left, and starting a program for each question costs a busy process
 * far more than the answer.
 *
 * It answers only when it is sure to ask the daemon that the CLI would ask: the program is Docker, and `DOCKER_HOST`, which
 * goes before every context, names a unix socket. It answers only with what the daemon said in full. In every other case,
 * and when anything goes wrong, it returns nothing, and the caller starts the CLI as before.
 */
const MAX_ANSWER_BYTES = 1024 * 1024;
const FULL_ID = /^[a-f0-9]{64}$/u;

/** The socket behind `DOCKER_HOST` in the environment that the CLI would get, or undefined when that is anything else. */
function engineSocket(binaryPath: string, cliEnv: NodeJS.ProcessEnv): string | undefined {
  // By its name and by what the name leads to: another program can go by a host of its own.
  if (
    path.basename(binaryPath) !== "docker" ||
    containerRuntimeFromExecutable(binaryPath) !== "docker"
  )
    return undefined;
  const host = ownField(cliEnv, "DOCKER_HOST");
  return host !== undefined && regExpTest(/^unix:\/\/\/[^\s?#%]+$/u, host)
    ? host.slice("unix://".length)
    : undefined;
}

/**
 * The full ids of every container, running or not, that carries all of `labels`, as the daemon lists them now. Undefined
 * when the daemon was not asked, or did not answer in full within `timeoutMs`.
 */
export function listContainersByLabels(
  binaryPath: string,
  cliEnv: NodeJS.ProcessEnv,
  labels: readonly string[],
  timeoutMs: number,
): Promise<readonly string[] | undefined> {
  const socketPath = engineSocket(binaryPath, cliEnv);
  if (socketPath === undefined || labels.length === 0) return Promise.resolve(undefined);
  const question = `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: labels }))}`;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => end(undefined), timeoutMs);
    // No agent: a connection of its own for each question, so that none is answered on a stale one.
    const request = http.request(
      { socketPath, path: question, method: "GET", headers: { host: "docker" }, agent: false },
      (response) => {
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) end(undefined);
          else chunks.push(chunk);
        });
        response.on("error", () => end(undefined));
        response.on("aborted", () => end(undefined));
        response.on("end", () =>
          end(
            response.statusCode === 200 && response.complete
              ? idsOf(Buffer.concat(chunks).toString("utf8"))
              : undefined,
          ),
        );
      },
    );
    const end = (ids: readonly string[] | undefined): void => {
      clearTimeout(timer);
      resolve(ids);
      request.destroy();
    };
    request.on("error", () => end(undefined));
    request.end();
  });
}

/** The ids in the daemon's answer; undefined when it is no list, or one entry has no full id. */
function idsOf(answer: string): readonly string[] | undefined {
  let rows: unknown;
  try {
    rows = JSON.parse(answer);
  } catch {
    return undefined;
  }
  if (!Array.isArray(rows)) return undefined;
  const ids = rows.map((row: unknown) =>
    typeof row === "object" && row !== null ? ownField(row, "Id") : undefined,
  );
  return ids.every((id): id is string => typeof id === "string" && regExpTest(FULL_ID, id))
    ? ids
    : undefined;
}
