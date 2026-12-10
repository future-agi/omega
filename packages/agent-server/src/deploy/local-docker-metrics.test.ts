import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { appendLocalMetricSamples, LOCAL_METRIC_HISTORY_CAP, readLocalMetricHistory } from "./local-docker-history.js";
import { localDockerMetrics } from "./local-docker-ops.js";
import * as records from "./local-record.js";

// Synthetic Docker runner only: no daemon, no network, no real sleeping.
const NAME = "metrics-fixture", PREFIX = records.DEFAULT_RESOURCE_PREFIX, ID = "d".repeat(64);
const NAMES = records.localNames(PREFIX, NAME);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const STATE = "{{.State.Running}} {{.RestartCount}}";
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-local-metrics-"));
  records.writeLocalRecord(root, { schema: records.LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 43123,
    volume: NAMES.volume, studio: false, current: 2, revisions: [1, 2].map((revision) => ({ revision, image: NAMES.image(revision),
      container: NAMES.container(revision), createdAt: "2026-11-01T00:00:00Z", status: revision === 2 ? "live" as const : "replaced" as const,
      bundleSha256: String(revision).repeat(64), contentSha256: "c".repeat(64) })) });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fakeDocker(options: { running?: boolean; restarts?: number; stats?: string[]; owner?: string; labelName?: string } = {}) {
  const calls: string[][] = [];
  const owner = options.owner ?? createHash("sha256").update(realpathSync(root)).digest("hex");
  let read = 0;
  const docker: DockerRunner = async (args, _options?: DockerCallOptions) => {
    calls.push([...args]);
    if (args[0] === "stats") {
      const stats = options.stats ?? [JSON.stringify({ CPUPerc: "12.50%", MemUsage: "10MiB / 1.5GiB", NetIO: "1.5kB / 2MB", BlockIO: "0B / 0B" })];
      return { ...OK, stdout: stats[Math.min(read++, stats.length - 1)]! };
    }
    if (args.includes(STATE)) return { ...OK, stdout: `${options.running ?? true} ${options.restarts ?? 3}` };
    return { ...OK, stdout: JSON.stringify({ id: ID, labels: { [records.LABELS.owner]: owner, [records.LABELS.name]: options.labelName ?? NAME, [records.LABELS.prefix]: PREFIX } }) };
  };
  return { docker, calls };
}
const series = (result: Awaited<ReturnType<typeof localDockerMetrics>>, metric: string) => result?.series.find((item) => item.metric === metric)?.values;

describe("localDockerMetrics", () => {
  it("local metrics read the recorded container's docker stats as the control plane's metric rows", async () => {
    const fake = fakeDocker();
    const result = await localDockerMetrics({ projectRoot: root, name: NAME, docker: fake.docker });
    expect(result).toMatchObject({ revision: 2, container: ID.slice(0, 12), step: "1s", samples: 1 });
    expect(series(result, "cpu_usage")).toEqual([0.125]);
    expect(series(result, "memory_usage")).toEqual([10 * 1048576]);
    expect(series(result, "replica_count")).toEqual([1]);
    expect(series(result, "in_flight")).toEqual([null]);
    expect(series(result, "net_rx_bytes")).toEqual([1500]);
    expect(series(result, "net_tx_bytes")).toEqual([2_000_000]);
    expect(series(result, "restart_count")).toEqual([3]);
    // Stats are read by the immutable id, never by the mutable name.
    expect(fake.calls.find((args) => args[0] === "stats")).toEqual(["stats", "--no-stream", "--format", "{{json .}}", ID]);
    // A revision is read from its own recorded container; a field Docker does not give is null, never a guess.
    const odd = fakeDocker({ stats: [JSON.stringify({ CPUPerc: "--", MemUsage: "garbage" })] });
    const older = await localDockerMetrics({ projectRoot: root, name: NAME, revision: 1, metrics: ["cpu_usage", "memory_usage"], docker: odd.docker });
    expect(older?.revision).toBe(1);
    expect(older?.series).toEqual([{ metric: "cpu_usage", values: [null] }, { metric: "memory_usage", values: [null] }]);
    expect(odd.calls[0]).toContain(NAMES.container(1));
  });

  it("local metrics refuse a container the record does not name, and --start/--end, before docker runs", async () => {
    for (const fake of [fakeDocker({ owner: "0".repeat(64) }), fakeDocker({ labelName: "someone-else" })]) {
      await expect(localDockerMetrics({ projectRoot: root, name: NAME, docker: fake.docker })).rejects.toThrow(/does not own|not name|no container/i);
      expect(fake.calls.some((args) => args[0] === "stats")).toBe(false);
    }
    const fake = fakeDocker();
    await expect(localDockerMetrics({ projectRoot: root, name: NAME, revision: 9, docker: fake.docker })).rejects.toThrow(/revision/i);
    for (const samples of [0, 61, 1.5, Number.NaN]) {
      await expect(localDockerMetrics({ projectRoot: root, name: NAME, samples, docker: fake.docker }), String(samples)).rejects.toThrow(/samples/i);
    }
    await expect(localDockerMetrics({ projectRoot: root, name: NAME, metrics: ["nope"], docker: fake.docker })).rejects.toThrow(/metric/i);
    expect(fake.calls).toEqual([]);
    expect(await localDockerMetrics({ projectRoot: path.join(root, "elsewhere"), name: NAME, docker: fake.docker })).toBeUndefined();
  });

  it("--samples takes k readings one second apart and honours abort", async () => {
    const fake = fakeDocker({ stats: ["10", "20", "30"].map((cpu) => JSON.stringify({ CPUPerc: `${cpu}%`, MemUsage: "1B / 1GiB", NetIO: "0B / 0B" })) });
    const waits: number[] = [];
    const result = await localDockerMetrics({ projectRoot: root, name: NAME, samples: 3, docker: fake.docker, sleep: async (ms) => { waits.push(ms); } });
    expect(result?.samples).toBe(3);
    expect(series(result, "cpu_usage")).toEqual([0.1, 0.2, 0.3]);
    expect(series(result, "replica_count")).toEqual([1, 1, 1]);
    expect(waits).toEqual([1000, 1000]);
    expect(fake.calls.filter((args) => args[0] === "stats")).toHaveLength(3);

    const controller = new AbortController(), again = fakeDocker();
    await expect(localDockerMetrics({ projectRoot: root, name: NAME, samples: 5, docker: again.docker, signal: controller.signal,
      sleep: async () => { controller.abort(); } })).rejects.toThrow(/abort/i);
    expect(again.calls.filter((args) => args[0] === "stats")).toHaveLength(1);
    // The real timer wakes at once on abort instead of waiting out the second.
    const early = new AbortController(); early.abort();
    const started = Date.now();
    await expect(localDockerMetrics({ projectRoot: root, name: NAME, samples: 2, docker: fakeDocker().docker, signal: early.signal })).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("a stopped local deployment reports replica_count 0 without reading stats", async () => {
    const fake = fakeDocker({ running: false, restarts: 2 });
    const result = await localDockerMetrics({ projectRoot: root, name: NAME, docker: fake.docker });
    expect(result?.running).toBe(false);
    expect(series(result, "replica_count")).toEqual([0]);
    expect(series(result, "cpu_usage")).toEqual([null]);
    expect(series(result, "restart_count")).toEqual([2]);
    expect(fake.calls.some((args) => args[0] === "stats")).toBe(false);
  });
});

describe("local metrics history", () => {
  const dir = () => records.recordDirectory(root, NAME);
  it("METRICS-LOCAL-HISTORY-RANGE: each reading is saved, and --start/--end read the saved range without calling docker", async () => {
    const fake = fakeDocker();
    const before = Date.now();
    await localDockerMetrics({ projectRoot: root, name: NAME, docker: fake.docker, samples: 2, sleep: async () => {} });
    const after = Date.now();
    const saved = readLocalMetricHistory(dir());
    expect(saved).toHaveLength(2);
    expect(saved.every((sample) => sample.revision === 2 && sample.at >= before && sample.at <= after)).toBe(true);
    const calls = fake.calls.length;
    const inRange = await localDockerMetrics({ projectRoot: root, name: NAME, docker: fake.docker, start: before - 1000, end: after + 1000, metrics: ["cpu_usage"] });
    expect(inRange).toMatchObject({ revision: 2, step: "sample", samples: 2 });
    expect(series(inRange, "cpu_usage")).toEqual([0.125, 0.125]);
    expect(inRange!.times).toEqual(saved.map((sample) => sample.at));
    const outside = await localDockerMetrics({ projectRoot: root, name: NAME, docker: fake.docker, start: after + 1000, end: after + 2000 });
    expect(outside).toMatchObject({ samples: 0 });
    // The end is exclusive, and another revision's samples are not returned.
    expect((await localDockerMetrics({ projectRoot: root, name: NAME, docker: fake.docker, revision: 1, start: 0 }))!.samples).toBe(0);
    expect((await localDockerMetrics({ projectRoot: root, name: NAME, docker: fake.docker, start: 0, end: saved[0]!.at }))!.samples).toBe(0);
    expect(fake.calls.length).toBe(calls);
  });

  it("METRICS-LOCAL-HISTORY-CAP: past the cap the oldest samples are dropped, the file stays 0600", () => {
    const make = (at: number) => ({ at, revision: 2, values: { cpu_usage: 0.1 } });
    appendLocalMetricSamples(dir(), Array.from({ length: LOCAL_METRIC_HISTORY_CAP }, (_, index) => make(index)));
    appendLocalMetricSamples(dir(), [make(LOCAL_METRIC_HISTORY_CAP), make(LOCAL_METRIC_HISTORY_CAP + 1)]);
    const saved = readLocalMetricHistory(dir());
    expect(saved).toHaveLength(LOCAL_METRIC_HISTORY_CAP);
    expect(saved[0]!.at).toBe(2);
    expect(saved.at(-1)!.at).toBe(LOCAL_METRIC_HISTORY_CAP + 1);
    expect(lstatSync(path.join(dir(), "metrics-history.jsonl")).mode & 0o777).toBe(0o600);
  });

  it("METRICS-LOCAL-HISTORY-SYMLINK: a symbolic-link history file is refused, never followed", async () => {
    symlinkSync(path.join(root, "elsewhere"), path.join(dir(), "metrics-history.jsonl"));
    expect(() => appendLocalMetricSamples(dir(), [{ at: 1, revision: 2, values: {} }])).toThrow("The metrics history file is a symbolic link.");
    // A reading still succeeds: the history is best effort.
    await expect(localDockerMetrics({ projectRoot: root, name: NAME, docker: fakeDocker().docker })).resolves.toMatchObject({ samples: 1 });
  });
});
