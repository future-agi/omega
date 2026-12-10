import { spawnSync } from "node:child_process";

const OUTPUT_LIMIT = 3_000;
const STATE_FORMAT =
  '{"status":{{json .State.Status}},"exitCode":{{.State.ExitCode}},' +
  '"oomKilled":{{.State.OOMKilled}},"error":{{json .State.Error}}}';

interface DockerOutput {
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  status?: number | null;
  error?: Error;
}

function bounded(value: unknown): string {
  const text = String(value ?? "")
    .replace(/(postgres(?:ql)?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/giu, "$1[redacted]@")
    .replace(/(POSTGRES_PASSWORD=)[^\s]+/gu, "$1[redacted]");
  return text.length <= OUTPUT_LIMIT ? text : `[truncated; final ${OUTPUT_LIMIT} characters]\n${text.slice(-OUTPUT_LIMIT)}`;
}

function failureDetail(error: unknown): string {
  if (!(error instanceof Error)) return bounded(error);
  const output = error as Error & DockerOutput;
  return [bounded(error.message), output.status === undefined ? "" : `exit=${output.status}`,
    output.stdout ? `stdout: ${bounded(output.stdout)}` : "",
    output.stderr ? `stderr: ${bounded(output.stderr)}` : ""].filter(Boolean).join("\n");
}

/**
 * Failure-only diagnostics for uniquely named test containers. Fixtures retain exited containers
 * instead of using --rm: otherwise an immediate initdb failure destroys its logs before inspection.
 * Their existing teardown removes the container AND anonymous data volume with docker rm -f -v.
 * Never inspects env/config; captures both log streams because Postgres writes startup errors to stderr.
 */
export function postgresStartupFailure(
  container: string,
  cause: unknown,
  lastReadinessError?: unknown,
  docker: (args: string[]) => DockerOutput = (args) => spawnSync("docker", args, {
    encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  })
): string {
  const capture = (args: string[]): string => {
    try {
      const result = docker(args);
      return [result.error ? failureDetail(result.error) : "", `exit=${result.status ?? "unknown"}`,
        result.stdout ? `stdout: ${bounded(result.stdout)}` : "",
        result.stderr ? `stderr: ${bounded(result.stderr)}` : ""].filter(Boolean).join("\n");
    } catch (error) {
      return failureDetail(error);
    }
  };
  return [failureDetail(cause),
    `last readiness failure: ${lastReadinessError === undefined ? "not attempted" : failureDetail(lastReadinessError)}`,
    `container ${container} state:\n${capture(["inspect", "--format", STATE_FORMAT, container])}`,
    `container ${container} startup logs:\n${capture(["logs", "--timestamps", "--tail", "100", container])}`
  ].join("\n");
}
