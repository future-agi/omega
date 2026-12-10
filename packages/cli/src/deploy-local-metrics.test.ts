import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DockerResult, DockerRunner } from "@omega/agent-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";

// The real localDockerMetrics runs against a synthetic Docker runner: flags, Docker arguments and output are checked
// together. No Docker daemon, no network, no waiting.
const fake = vi.hoisted(() => ({ docker: undefined as unknown, signal: undefined as AbortSignal | undefined }));
const { LABELS: labels } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, localDockerMetrics: (options: Parameters<typeof actual.localDockerMetrics>[0]) =>
    (fake.signal = options.signal, actual.localDockerMetrics({ ...options, docker: fake.docker as DockerRunner, sleep: async () => {} })) };
});

const NAME = "sample", PREFIX = "omega-deploy", ID = "e".repeat(64);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string, calls: string[][], running: boolean, netio: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-metrics-cli-")));
  const directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 43123,
    volume: `${PREFIX}-${NAME}-data`, studio: false, current: 2, revisions: [{ revision: 2, image: `${PREFIX}-${NAME}:r2`, container: `${PREFIX}-${NAME}-r2`,
      createdAt: "2026-11-01T00:00:00Z", status: "live", bundleSha256: "2".repeat(64), contentSha256: "c".repeat(64) }] }));
  calls = []; running = true; fake.signal = undefined; netio = "1kB / 2kB";
  const owner = createHash("sha256").update(root).digest("hex");
  fake.docker = (async (args: readonly string[]): Promise<DockerResult> => {
    calls.push([...args]);
    if (args[0] === "stats") return { ...OK, stdout: JSON.stringify({ CPUPerc: "50.00%", MemUsage: "2MiB / 1GiB", NetIO: netio, BlockIO: "0B / 0B" }) };
    if (args.includes("{{.State.Running}} {{.RestartCount}}")) return { ...OK, stdout: `${running} 0` };
    return { ...OK, stdout: JSON.stringify({ id: ID, labels: { [labels.owner]: owner, [labels.name]: NAME, [labels.prefix]: PREFIX } }) };
  }) satisfies DockerRunner;
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const flags = () => ["--local-docker", "--project", root, "--name", NAME];

describe("omega deploy metrics --local-docker", () => {
  it("local metrics read the recorded container's docker stats as the control plane's metric rows", async () => {
    const run = capture();
    expect(await deployCommand(["metrics", ...flags()], run.io)).toBe(0);
    expect(run.out[0]).toBe("metric          unit   points  latest  min  max");
    expect(run.out.find((line) => line.startsWith("cpu_usage"))).toBe("cpu_usage       cores  1  0.50 cores  0.50 cores  0.50 cores");
    expect(run.out.find((line) => line.startsWith("memory_usage"))).toContain("2.00 MiB");
    expect(run.out.find((line) => line.startsWith("replica_count"))).toMatch(/^replica_count {3}count {2}1 {2}1 {2}1 {2}1$/);
    expect(run.out.find((line) => line.startsWith("in_flight"))).toMatch(/ 0 {2}- {2}- {2}-$/);
    const json = capture();
    expect(await deployCommand(["metrics", ...flags(), "--json", "--samples", "2", "--metrics", "cpu_usage,restart_count"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toEqual({ deployment: NAME, revision: 2, container: ID.slice(0, 12), step: "1s", samples: 2,
      series: [{ metric: "cpu_usage", values: [0.5, 0.5] }, { metric: "restart_count", values: [0, 0] }] });
    expect(deployHelp()).toContain("omega deploy metrics --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--revision <n>] [--metrics <csv>] [--samples <1..60> | --start <RFC3339> [--end <RFC3339>]] [--json]"); // --start and --end read saved history.
  });

  it("local metrics refuse a container the record does not name, and --samples with --start/--end, before docker runs", async () => {
    // Replaces the old refusal of --start/--end (a local container had no metrics history): they now read the saved history.
    for (const extra of [["--start", "2026-11-02T11:00:00Z"], ["--end", "2026-11-02T12:00:00Z"]]) {
      expect(() => parseDeployArgs(["metrics", ...flags(), ...extra], "/", {})).not.toThrow();
      expect(() => parseDeployArgs(["metrics", ...flags(), ...extra, "--samples", "2"], "/", {})).toThrow("--samples takes readings now");
    }
    expect(() => parseDeployArgs(["metrics", ...flags(), "--metrics", "cpu_usage,bogus"], "/", {})).toThrow("--metrics must be a CSV of");
    for (const samples of ["0", "61", "x", "1.5"]) expect(() => parseDeployArgs(["metrics", ...flags(), "--samples", samples], "/", {}), samples).toThrow("--samples");
    expect(() => parseDeployArgs(["logs", ...flags(), "--samples", "2"], "/", {})).toThrow("--samples is for omega deploy metrics");
    expect(() => parseDeployArgs(["metrics", "--control-plane", "http://127.0.0.1:1", "--token-file", "/x", "--name", NAME, "--samples", "2"], "/", {})).toThrow("--local-docker");
    expect(calls).toEqual([]);
    // A container whose labels are not this deployment's is never read.
    fake.docker = (async (args: readonly string[]) => { calls.push([...args]); return { ...OK, stdout: JSON.stringify({ id: ID, labels: {} }) }; }) satisfies DockerRunner;
    const run = capture();
    expect(await deployCommand(["metrics", ...flags()], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("Deploy with omega deploy --local-docker");
    expect(calls.some((args) => args[0] === "stats")).toBe(false);
    // No deployment at all: exit 1 with the local hint.
    const none = capture();
    expect(await deployCommand(["metrics", "--local-docker", "--project", path.join(root, "nowhere"), "--name", NAME], none.io)).toBe(1);
    expect(none.err.join("\n")).toContain("No local Docker deployment named");
  });

  it("a stopped local deployment reports replica_count 0 and exits 1", async () => {
    running = false;
    const run = capture();
    expect(await deployCommand(["metrics", ...flags()], run.io)).toBe(1);
    expect(run.out.find((line) => line.startsWith("replica_count"))).toMatch(/ 1 {2}0 {2}0 {2}0$/);
    expect(calls.some((args) => args[0] === "stats")).toBe(false);
    const json = capture();
    expect(await deployCommand(["metrics", ...flags(), "--json"], json.io)).toBe(1);
    expect(JSON.parse(json.out.join("\n")).series.find((item: { metric: string }) => item.metric === "replica_count").values).toEqual([0]);
  });

  it("local metrics abort the readings on SIGINT or SIGTERM and remove their handlers afterwards", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const inner = fake.docker as DockerRunner;
      fake.docker = (async (args: readonly string[], options?: unknown) => {
        if (args[0] === "stats") process.emit(signal);
        return inner(args, options as never);
      }) satisfies DockerRunner;
      const run = capture();
      expect(await deployCommand(["metrics", ...flags(), "--samples", "2"], run.io), signal).toBe(1);
      // The command passed a signal, it was not aborted before the signal arrived, and it is aborted by it.
      expect(fake.signal, signal).toBeInstanceOf(AbortSignal);
      expect(fake.signal!.aborted, signal).toBe(true);
      expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], signal).toEqual(before);
    }
    // A run that finishes leaves no handler behind either, and its signal was never aborted.
    fake.docker = (async () => OK) satisfies DockerRunner;
    const done = capture();
    await deployCommand(["metrics", ...flags()], done.io);
    expect(fake.signal!.aborted).toBe(false);
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });

  it("local metrics print net values below 1 MiB as bytes or KiB, not 0.00 MiB", async () => {
    netio = "512B / 3kB";
    const run = capture();
    expect(await deployCommand(["metrics", ...flags()], run.io)).toBe(0);
    const rx = run.out.find((line) => line.startsWith("net_rx_bytes"))!, tx = run.out.find((line) => line.startsWith("net_tx_bytes"))!;
    expect(rx).toContain("512 B");
    expect(tx).toContain("2.93 KiB");
    expect(rx + tx).not.toContain("0.00 MiB");
    netio = "5MB / 0B";
    const big = capture();
    await deployCommand(["metrics", ...flags()], big.io);
    expect(big.out.find((line) => line.startsWith("net_rx_bytes"))).toContain("4.77 MiB");
  });

  it("a stopped container's footer says it is stopped and no stats were read", async () => {
    running = false;
    const run = capture();
    expect(await deployCommand(["metrics", ...flags(), "--samples", "3"], run.io)).toBe(1);
    const footer = run.out.at(-1)!;
    expect(footer).toContain("is stopped");
    expect(footer).toContain("no stats were read");
    expect(footer).not.toMatch(/\d+ readings? from docker stats/);
    // A running container keeps the reading count.
    running = true;
    const live = capture();
    await deployCommand(["metrics", ...flags(), "--samples", "2"], live.io);
    expect(live.out.at(-1)).toContain("2 readings from docker stats");
  });

  it("metrics --control-plane refuses --revision, as it refuses --samples", () => {
    const control = ["metrics", "--control-plane", "http://127.0.0.1:1", "--token-file", "/x", "--name", NAME];
    expect(() => parseDeployArgs([...control, "--revision", "2"], "/", {})).toThrow("--local-docker");
    expect(() => parseDeployArgs([...control, "--samples", "2"], "/", {})).toThrow("--local-docker");
  });
});
