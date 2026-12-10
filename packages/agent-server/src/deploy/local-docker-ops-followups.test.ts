import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { LocalDeployError } from "./local-record.js";
import { localDockerLogs, localDockerMetrics } from "./local-docker-ops.js";
import * as records from "./local-record.js";

// Follow-ups to the local logs and metrics: a failed state read is not a stopped container, and a restored container
// that is not running ends the follow instead of announcing the revision already followed. Synthetic Docker only.
const NAME = "followups-fixture", PREFIX = records.DEFAULT_RESOURCE_PREFIX;
const NAMES = records.localNames(PREFIX, NAME);
const ID = (revision: number) => String(revision).repeat(64);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const STATE = "{{.State.Running}} {{.RestartCount}}";
type StreamOptions = DockerCallOptions & { readonly onStreamLine?: (stream: "stdout" | "stderr", line: string) => void };
let root: string;
function save(current: number): void {
  records.writeLocalRecord(root, { schema: records.LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 43123, volume: NAMES.volume, studio: false, current,
    revisions: [1, 2].map((revision) => ({ revision, image: NAMES.image(revision), container: NAMES.container(revision), createdAt: `2026-11-0${revision}T00:00:00Z`,
      status: "live" as const, bundleSha256: String(revision).repeat(64), contentSha256: "c".repeat(64) })) });
}
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omega-local-followups-")); save(1); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const owner = () => createHash("sha256").update(realpathSync(root)).digest("hex");
const identity = (number: number): DockerResult => ({ ...OK, stdout: JSON.stringify({ id: ID(number), labels: {
  [records.LABELS.owner]: owner(), [records.LABELS.name]: NAME, [records.LABELS.prefix]: PREFIX } }) });

describe("localDockerMetrics state reads", () => {
  /** `states` answers each state read in turn (the last one repeats); a string is stdout, an object is a failed call. */
  function metricsDocker(states: readonly (string | DockerResult)[]) {
    let read = 0;
    const docker: DockerRunner = async (args) => {
      if (args[0] === "stats") return { ...OK, stdout: JSON.stringify({ CPUPerc: "1.00%", MemUsage: "1MiB / 2MiB", NetIO: "1B / 2B" }) };
      if (args.includes(STATE)) {
        const next = states[Math.min(read++, states.length - 1)]!;
        return typeof next === "string" ? { ...OK, stdout: next } : next;
      }
      return identity(2);
    };
    return docker;
  }
  const options = (docker: DockerRunner, extra: object = {}) => ({ projectRoot: root, name: NAME, docker, sleep: async () => undefined, ...extra });

  it("a failed state read is a typed error, not a stopped container", async () => {
    const blip = metricsDocker([{ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }]);
    const error = await localDockerMetrics(options(blip)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalDeployError);
    expect((error as Error).message).toMatch(/could not read container state/i);
  });

  it("a failed state read on a later sample is the same typed error, not a stopped container", async () => {
    const removed = metricsDocker(["true 0", { code: 1, stdout: "", stderr: "No such container" }]);
    await expect(localDockerMetrics(options(removed, { samples: 2 }))).rejects.toThrow(/could not read container state/i);
  });

  it("a state read with an unreadable answer is the same typed error", async () => {
    await expect(localDockerMetrics(options(metricsDocker(["garbage"])))).rejects.toThrow(/could not read container state/i);
  });

  it("(control) a container that really is stopped keeps replica_count 0", async () => {
    const result = await localDockerMetrics(options(metricsDocker(["false 4"])));
    expect(result?.running).toBe(false);
    expect(result?.series.find((item) => item.metric === "replica_count")?.values).toEqual([0]);
    expect(result?.series.find((item) => item.metric === "restart_count")?.values).toEqual([4]);
  });
});

describe("localDockerLogs follow of a restored revision", () => {
  const lockFile = () => path.join(records.recordDirectory(realpathSync(root), NAME), "lifecycle-lock.json");
  /** Revision 1 prints, a failed redeploy holds the lock and restores it; `restoredRunning` is what the restore check finds. */
  function restoreFake(restoredRunning: boolean) {
    const calls: string[][] = [];
    let segment = 0, reads = 0;
    const docker: DockerRunner = async (args, streamOptions?: StreamOptions) => {
      calls.push([...args]);
      if (args[0] === "logs") {
        segment += 1;
        streamOptions?.onStreamLine?.("stdout", segment === 1 ? "2026-11-02T12:00:00Z before the redeploy" : "2026-11-02T12:00:09Z after the rollback");
        if (segment === 1) {
          writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, startedAt: Date.now(), op: "deploy", owner: "fixture" }), { mode: 0o600 });
          setTimeout(() => { rmSync(lockFile()); }, 300);
        }
        return OK;
      }
      if (args.includes("{{.State.Running}}")) {
        // The first read, as the stream ends, finds the container stopped by the redeploy; the next is the restore check.
        reads += 1;
        return { ...OK, stdout: reads === 2 && restoredRunning ? "true" : "false" };
      }
      return identity(1);
    };
    return { docker, calls };
  }
  async function follow(docker: DockerRunner) {
    const events: Record<string, unknown>[] = [];
    for await (const event of localDockerLogs({ projectRoot: root, name: NAME, follow: true, docker })) events.push(event as unknown as Record<string, unknown>);
    return events.map((event) => event.kind === "line" ? event.line : event);
  }

  it("a restore that is not running ends the follow, with no marker for the revision already followed", async () => {
    const fake = restoreFake(false);
    expect(await follow(fake.docker)).toEqual(["2026-11-02T12:00:00Z before the redeploy", { kind: "end", reason: "container stopped" }]);
    expect(fake.calls.filter((args) => args[0] === "logs")).toHaveLength(1);
  });

  it("(control) a restore that is running resumes with the marker", async () => {
    const fake = restoreFake(true);
    expect(await follow(fake.docker)).toEqual(["2026-11-02T12:00:00Z before the redeploy", { kind: "revision", from: 1, to: 1 },
      "2026-11-02T12:00:09Z after the rollback", { kind: "end", reason: "container stopped" }]);
  });
});
