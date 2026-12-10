import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeploymentControlPlane, DeploymentLogEvent, DeploymentLogOptions, DeploymentSummary } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { deployLogsCommand } from "./deploy-logs.js";

const BASE = "https://cp.example/omega";
const ID = "dep-0123456789abcdef";
const TOKEN = ["test", "management", "credential"].join("-");
const FLAGS = ["--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample"];
const NOW = Date.parse("2026-11-02T12:00:00Z");
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function remote(extra: readonly string[] = []): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-logs-filter-"));
  directories.push(dir);
  const file = path.join(dir, "token");
  await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
  return ["logs", "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra];
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
function line(text: string, at: string | null = "2026-11-02T12:00:00Z"): DeploymentLogEvent {
  // An undated line has at: null on the wire; the event type says string, so cast for the fixture.
  return { kind: "line", seq: null, at, line: text, source: "runtime", revision: 3 } as unknown as DeploymentLogEvent;
}
function streaming(events: readonly DeploymentLogEvent[]) {
  const asked: DeploymentLogOptions[] = [];
  const requests: string[] = [];
  const unexpected = (method: string) => () => { requests.push(method); throw new Error(`unexpected ${method} call`); };
  const current: DeploymentSummary = {
    id: ID, name: "sample", revision: 3, status: "live", url: null, studioUrl: null, message: null, liveRevision: 3,
    revisionCount: 3, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z"
  };
  const client: DeploymentControlPlane = {
    create: unexpected("create"), list: unexpected("list"), get: unexpected("get"), health: unexpected("health"),
    revisions: unexpected("revisions"), rollback: unexpected("rollback"), rotateToken: unexpected("rotateToken"), delete: unexpected("delete"),
    find: async () => { requests.push("find"); return current; },
    logs: (_id, options) => { requests.push("logs"); asked.push(options); return (async function* () { yield* events; })(); }
  };
  return { client, asked, requests };
}
async function run(extra: readonly string[], events: readonly DeploymentLogEvent[]) {
  const stream = streaming(events), view = capture();
  const code = await deployLogsCommand(parseDeployArgs(await remote(extra)), view.io, createDeployOutputRedactor(), () => stream.client);
  return { ...view, ...stream, code };
}
const END: DeploymentLogEvent = { kind: "end", reason: "complete" };

describe("omega deploy logs: filters", () => {
  it.each([["30s", 30_000], ["5m", 300_000], ["2h", 7_200_000], ["1d", 86_400_000]] as const)("filters --since %s inclusively from one captured clock", async (duration, milliseconds) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const cutoff = NOW - milliseconds;
    const result = await run(["--since", duration], [line("old", new Date(cutoff - 1).toISOString()), line("boundary", new Date(cutoff).toISOString()), line("new"), END]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(["boundary", "new"]);
    expect(result.asked).toEqual([{ source: "runtime", follow: false }]);
  });

  it.each(["2026-11-02T11:55:00Z", "2026-11-02T13:55:00+02:00"])("accepts RFC3339 %s and retains lines with no timestamp", async (since) => {
    const result = await run(["--since", since], [line("old", "2026-11-02T11:54:59Z"), line("boundary", "2026-11-02T11:55:00Z"), line("undated", null), END]);
    expect(result.out).toEqual(["boundary", "undated"]);
  });

  it.each<[string[]]>([[[]], [["--json"]]])("matches literal case-sensitive text after redaction with %j", async (mode) => {
    const result = await run(["--grep", "a.b", ...mode], [line("aXb"), line("A.B"), line("keep a.b"), END]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(mode.length ? [JSON.stringify(line("keep a.b"))] : ["keep a.b"]);
  });

  it("combines both filters in JSON and excludes nonmatching end records without losing exit status", async () => {
    const result = await run(["--json", "--since", "2026-11-02T11:55:00Z", "--grep", "keep"], [
      line("keep old", "2026-11-02T11:54:59Z"), line("drop"), line("keep new"), line("keep undated", null), { kind: "end", reason: "nothing is running" }
    ]);
    expect(result.out.map((text) => JSON.parse(text) as unknown)).toEqual([line("keep new"), line("keep undated", null)]);
    expect(result.code).toBe(1);
  });

  it("matches the JSON line content rather than metadata or escaped JSON syntax", async () => {
    expect((await run(["--json", "--grep", "runtime"], [line("other"), END])).out).toEqual([]);
    const result = await run(["--json", "--grep", "\nnext"], [line("first\nnext"), END]);
    expect(result.out.map((text) => JSON.parse(text) as unknown)).toEqual([line("first\nnext")]);
  });

  it.each<[string[]]>([[[]], [["--json"]]])("keeps follow enabled while filtering later events with %j", async (mode) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const result = await run(["--follow", "--since", "5m", "--grep", "keep", ...mode], [line("keep old", "2026-11-02T11:54:59Z"), line("drop"), line("keep first"), line("keep later", "2026-11-02T12:01:00Z"), END]);
    expect(result.asked).toEqual([{ source: "runtime", follow: true }]);
    expect(result.out).toEqual(mode.length ? [JSON.stringify(line("keep first")), JSON.stringify(line("keep later", "2026-11-02T12:01:00Z"))] : ["keep first", "keep later"]);
  });

  it.each<[string[]]>([[[]], [["--json"]]])("cannot match a credential before redaction with %j", async (mode) => {
    // Assemble a token-shaped test value without storing a token-shaped literal in source.
    const shaped = ["sk", "test", "x".repeat(32)].join("-");
    const dir = await mkdtemp(path.join(tmpdir(), "omega-logs-redaction-"));
    directories.push(dir);
    const file = path.join(dir, "token");
    await writeFile(file, `${shaped}\n`, { mode: 0o600 });
    for (const grep of [shaped, "[redacted]"]) {
      const view = capture();
      const stream = streaming([line(`credential ${shaped}`), END]);
      const args = ["logs", "--control-plane", BASE, "--token-file", file, "--name", "sample", "--grep", grep, ...mode];
      expect(await deployLogsCommand(parseDeployArgs(args), view.io, createDeployOutputRedactor(), () => stream.client)).toBe(0);
      expect([...view.out, ...view.err].join("\n")).not.toContain(shaped);
      if (grep === shaped) expect(view.out).toEqual([]);
      else { expect(view.out).toHaveLength(1); expect(view.out[0]).toContain("[redacted]"); }
    }
  });

  it.each(["", "-5m", "1.5h", "5w", "tomorrow", "2026-11-02", "2026-11-02T12:00:00", "2026-02-30T12:00:00Z", "2026-11-02T24:00:00Z", "999999999999999999999d"])("refuses bad --since %j as usage before any request", async (since) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
    const view = capture();
    expect(() => parseDeployArgs(["logs", ...FLAGS, "--since", since])).toThrow("--since");
    expect(await deployCommand(["logs", ...FLAGS, "--since", since], view.io)).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(view.err.join("\n")).toContain("--since");
  });

  it("refuses an empty grep as usage and revalidates direct command callers before connecting", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
    expect(await deployCommand(["logs", ...FLAGS, "--grep", ""], capture().io)).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const fields of [{ since: "bad" }, { grep: "" }]) {
      const stream = streaming([]), connect = vi.fn(() => stream.client);
      await expect(deployLogsCommand({ ...parseDeployArgs(["logs", ...FLAGS]), ...fields }, capture().io, createDeployOutputRedactor(), connect)).rejects.toThrow();
      expect(connect).not.toHaveBeenCalled();
      expect(stream.requests).toEqual([]);
    }
  });

  it("documents both flags and refuses them on other actions", () => {
    for (const [flag, value] of [["--since", "5m"], ["--grep", "text"]]) {
      expect(deployHelp()).toContain(flag);
      for (const action of ["status", "bundle"]) expect(() => parseDeployArgs([action!, ...FLAGS, flag!, value!])).toThrow(`${flag} is for omega deploy logs.`);
    }
    expect(deployHelp()).not.toContain("no time, query, severity or total-limit filters");
  });
});
