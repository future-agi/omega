// Whether a live local deployment's container runs (one concern): the container read omega serve's local deployments mount makes
// for a record that reads live when its running server did not answer a stop read (an unmanaged record, or a managed one whose
// stop read was unreadable). One `docker container inspect --format {{.State.Status}}` call names the recorded container: the
// managed boot's exact id when the managed receipt is the current revision's, else the current revision's container name. Docker's
// answer reads running, gone (no such container, or one that exited, was created and not started, or is dead) or unreadable (any
// other answer, exit or failure). Gone comes only from an answer Docker gave, so a timeout or a docker that cannot be run reads
// unreadable. This reads no file and no token; the answer is one of three words.

import type { DockerRunner } from "../deploy/docker-runner.js";
import type { LocalDeploymentRecord } from "../deploy/local-record.js";

/** What a live record's container read answers. */
export type LiveContainerRead = "running" | "gone" | "unreadable";

/** The most one container read may take. */
export const LIVE_CONTAINER_READ_TIMEOUT_MS = 5_000;

const CONTAINER_ID = /^[0-9a-f]{64}$/;
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;
/** States Docker reports for a container that exists and does not run. */
const NOT_RUNNING = new Set(["exited", "created", "dead"]);
const NO_SUCH = /no such (?:container|object)/iu;

/** A field the value holds as its own, else undefined: a read does not reach a prototype. */
const own = (value: unknown, field: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined;
const REGEXP_TEST = RegExp.prototype.test;
const regExpTest = (pattern: RegExp, value: string): boolean => Reflect.apply(REGEXP_TEST, pattern, [value]) as boolean;

/**
 * The container a live record names: the managed boot's id when the managed receipt is the current revision's and the id is 64
 * hex, else the current revision's container when it is a 64-hex id or a plain container name (not one that starts with "-"),
 * else undefined.
 */
export function recordedLiveContainer(record: LocalDeploymentRecord): string | undefined {
  const current = own(record, "current");
  if (typeof current !== "number") return undefined;
  const managed = own(record, "managed");
  const containerId = own(managed, "containerId");
  if (own(own(own(managed, "receipt"), "runtime"), "revision") === current && typeof containerId === "string" && regExpTest(CONTAINER_ID, containerId)) return containerId;
  const revisions = own(record, "revisions");
  const revision = Array.isArray(revisions) ? revisions.find((item: unknown) => own(item, "revision") === current) : undefined;
  const container = own(revision, "container");
  return typeof container === "string" && (regExpTest(CONTAINER_ID, container) || regExpTest(CONTAINER_NAME, container)) ? container : undefined;
}

/** Asks Docker whether the record's live container runs: one container inspect call, or none when the record names no container. */
export async function readLiveContainer(docker: DockerRunner, record: LocalDeploymentRecord): Promise<LiveContainerRead> {
  const container = recordedLiveContainer(record);
  if (container === undefined) return "unreadable";
  try {
    const result = await docker(["container", "inspect", "--format", "{{.State.Status}}", container], { timeoutMs: LIVE_CONTAINER_READ_TIMEOUT_MS });
    const code = own(result, "code"), stdout = own(result, "stdout"), stderr = own(result, "stderr");
    if (code === 0) {
      const state = typeof stdout === "string" ? stdout.trim() : "";
      return state === "running" ? "running" : NOT_RUNNING.has(state) ? "gone" : "unreadable";
    }
    return code === 1 && typeof stderr === "string" && NO_SUCH.test(stderr) ? "gone" : "unreadable";
  } catch {
    return "unreadable";
  }
}
