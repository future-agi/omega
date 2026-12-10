import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DockerCallOptions, DockerResult, DockerRunner } from "@omega/agent-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";
import { localLogsCommand } from "./deploy-local-management.js";

// The real localDockerLogs runs against a synthetic Docker runner, so the CLI flags, the Docker arguments and the
// per-line filtering are checked together. No Docker daemon, no network.
const fake = vi.hoisted(() => ({ docker: undefined as unknown }));
const { LABELS: labels } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return {
    ...actual,
    localDockerLogs: (options: Parameters<typeof actual.localDockerLogs>[0]) =>
      actual.localDockerLogs({ ...options, docker: fake.docker as DockerRunner })
  };
});

type StreamOptions = DockerCallOptions & { readonly onStreamLine?: (stream: "stdout" | "stderr", line: string) => void };
const NAME = "sample", PREFIX = "omega-deploy", ID = "b".repeat(64);
const NOW = Date.parse("2026-11-02T12:00:00Z");
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string;
let calls: string[][];
let lines: string[];
let running: boolean;

function container(revision: number): string { return `${PREFIX}-${NAME}-r${revision}`; }
function saveRecord(): void {
  const directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({
    schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 43123, volume: `${PREFIX}-${NAME}-data`,
    studio: false, current: 2, revisions: [{
      revision: 2, image: `${PREFIX}-${NAME}:r2`, container: container(2), createdAt: "2026-11-01T00:00:00Z",
      status: "live", bundleSha256: "2".repeat(64), contentSha256: "c".repeat(64)
    }]
  }));
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-logs-filter-")));
  saveRecord();
  calls = []; lines = []; running = true;
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
  fake.docker = (async (args: readonly string[], options?: StreamOptions): Promise<DockerResult> => {
    calls.push([...args]);
    if (args[0] === "logs") {
      for (const line of lines) options?.onStreamLine?.("stdout", line);
      return OK;
    }
    if (args[0] === "container" && args[1] === "inspect") {
      if (args.includes("{{.State.Running}}")) return { ...OK, stdout: String(running) };
      return { ...OK, stdout: JSON.stringify({ id: ID, labels: {
        [labels.owner]: owner, [labels.name]: NAME, [labels.prefix]: PREFIX
      } }) };
    }
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  }) satisfies DockerRunner;
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const flags = () => ["--local-docker", "--project", root, "--name", NAME];
const logsCall = () => calls.find((args) => args[0] === "logs");
const at = (milliseconds: number) => new Date(milliseconds).toISOString();

describe("omega deploy logs --local-docker: --since and --grep", () => {
  it("local logs --since keeps only lines at or after the bound, for a duration and an RFC3339 time", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    for (const [since, cutoff] of [["5m", NOW - 300_000], ["1d", NOW - 86_400_000], ["2026-11-02T11:55:00Z", Date.parse("2026-11-02T11:55:00Z")],
      ["2026-11-02T13:55:00+02:00", Date.parse("2026-11-02T11:55:00Z")]] as const) {
      calls = [];
      lines = [
        `${at(cutoff - 1)} old`, `${at(cutoff - 1).replace("Z", "999999Z")} old nanoseconds`,
        `${at(cutoff)} boundary`, `${at(cutoff).replace(".000Z", ".000000001Z")} boundary nanoseconds`,
        "2026-11-02T12:00:00.123456789Z new", "undated line"
      ];
      const run = capture();
      expect(await deployCommand(["logs", ...flags(), "--since", since], run.io), since).toBe(0);
      expect(run.out, since).toEqual([lines[2], lines[3], lines[4], "undated line"]);
      // The bound goes to Docker as one absolute RFC3339 time, fixed when the command starts.
      expect(logsCall(), since).toEqual(["logs", "--since", at(cutoff), "--timestamps", ID]);
      expect(run.err).toEqual([]);
    }
  });

  it("local logs --grep matches exactly as the control plane does", async () => {
    lines = ["2026-11-02T12:00:00Z aXb", "2026-11-02T12:00:00Z A.B", "2026-11-02T12:00:00Z keep a.b", "keep a.b undated"];
    for (const mode of [[], ["--json"]]) {
      const run = capture();
      expect(await deployCommand(["logs", ...flags(), "--grep", "a.b", ...mode], run.io)).toBe(0);
      // Literal, case-sensitive substring; filtered JSON holds matching line records only, no end record.
      expect(run.out).toEqual(mode.length
        ? [JSON.stringify({ kind: "line", stream: "stdout", line: lines[2] }), JSON.stringify({ kind: "line", stream: "stdout", line: lines[3] })]
        : [lines[2], lines[3]]);
    }
    // The Docker timestamp prefix is not part of the message; the reader's dropped-lines notice always shows.
    lines = ["2026-11-02T12:00:00.123456789Z first", "2026-11-02T12:00:01Z 2026 report", "[omega: 3 log lines dropped while the reader was slow]"];
    let only = capture();
    expect(await deployCommand(["logs", ...flags(), "--grep", "2026"], only.io)).toBe(0);
    expect(only.out).toEqual([lines[1], lines[2]]);
    only = capture();
    expect(await deployCommand(["logs", ...flags(), "--grep", "Z f"], only.io)).toBe(0);
    expect(only.out).toEqual([lines[2]]);
    // A pattern that starts with -- is text, as on the control plane.
    lines = ["2026-11-02T12:00:00Z run --verbose", "2026-11-02T12:00:00Z quiet"];
    let run = capture();
    expect(await deployCommand(["logs", ...flags(), "--grep=--verbose"], run.io)).toBe(0);
    expect(run.out).toEqual([lines[0]]);
    // The match is on the redacted line: a remembered secret cannot be found, its replacement can.
    lines = ["2026-11-02T12:00:00Z before synthetic-private-span after", "2026-11-02T12:00:00Z other"];
    for (const mode of [[], ["--json"]]) {
      for (const grep of ["synthetic-private-span", "[redacted]"]) {
        const output = createDeployOutputRedactor(); output.remember("synthetic-private-span");
        run = capture();
        expect(await localLogsCommand(parseDeployArgs(["logs", ...flags(), "--grep", grep, ...mode], "/", {}), run.io, output)).toBe(0);
        expect(run.out.join("\n")).not.toContain("synthetic-private-span");
        expect(run.out).toHaveLength(grep === "[redacted]" ? 1 : 0);
      }
    }
    // A failed end keeps its exit status and its stderr hint even when the end record is filtered out of JSON.
    calls = []; running = true;
    rmSync(path.join(root, ".omega"), { recursive: true, force: true });
    run = capture();
    expect(await deployCommand(["logs", ...flags(), "--grep", "a", "--json"], run.io)).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("no container");
  });

  it("a --since bound before 1970 reads the whole log, as on the control plane", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    lines = ["2026-11-02T11:00:00Z kept"];
    const run = capture();
    expect(await deployCommand(["logs", ...flags(), "--since", "1000000d"], run.io)).toBe(0);
    expect(run.out).toEqual(lines);
    expect(logsCall()).toEqual(["logs", "--since", "1970-01-01T00:00:00.000Z", "--timestamps", ID]);
  });

  it("local logs --since and --grep combine with --tail and --follow", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    running = false;
    lines = [`${at(NOW - 300_001)} keep old`, `${at(NOW - 1000)} drop`, `${at(NOW - 1000)} keep first`, `${at(NOW + 60_000)} keep later`];
    for (const mode of [[], ["--json"]]) {
      calls = [];
      const run = capture();
      expect(await deployCommand(["logs", ...flags(), "--tail", "5", "--follow", "--since", "5m", "--grep", "keep", ...mode], run.io)).toBe(0);
      expect(logsCall()).toEqual(["logs", "--tail", "5", "--follow", "--since", at(NOW - 300_000), "--timestamps", ID]);
      expect(run.out).toEqual(mode.length
        ? [lines[2], lines[3]].map((line) => JSON.stringify({ kind: "line", stream: "stdout", line }))
        : [lines[2], lines[3]]);
      expect(run.err).toEqual(mode.length ? [] : ["Log ended: container stopped"]);
    }
  });

  it("an invalid --since is refused before docker runs", async () => {
    for (const since of ["", "-5m", "1.5h", "5w", "tomorrow", "2026-11-02", "2026-11-02T12:00:00", "2026-02-30T12:00:00Z", "999999999999999999999d"]) {
      expect(() => parseDeployArgs(["logs", ...flags(), `--since=${since}`], "/", {}), since).toThrow("--since requires");
      const run = capture();
      expect(await deployCommand(["logs", ...flags(), `--since=${since}`], run.io), since).toBe(2);
      expect(run.out).toEqual([]);
    }
    const run = capture();
    expect(await deployCommand(["logs", ...flags(), "--grep="], run.io)).toBe(2);
    expect(calls).toEqual([]);
  });
});
