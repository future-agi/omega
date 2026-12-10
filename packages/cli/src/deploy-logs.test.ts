import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DeploymentClientError, type DeploymentControlPlane, type DeploymentDetail, type DeploymentLogEvent, type DeploymentLogOptions, type DeploymentRevision,
  type DeploymentSummary
} from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { deployLogsCommand } from "./deploy-logs.js";

// A fake deployments client, or a fetch fixture: no control plane, Docker or network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-management-token";
const ID = "dep-0123456789abcdef";
const FLAGS = ["--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample"];
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function remote(extra: readonly string[] = []): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-logs-"));
  directories.push(dir);
  const file = path.join(dir, "token");
  await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
  return ["logs", "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra];
}

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

function fake(overrides: Partial<DeploymentControlPlane>): DeploymentControlPlane {
  const unexpected = (method: string) => () => { throw new Error(`unexpected ${method} call`); };
  return {
    create: unexpected("create"), list: unexpected("list"), find: unexpected("find"), get: unexpected("get"), health: unexpected("health"),
    logs: unexpected("logs"), revisions: unexpected("revisions"), rollback: unexpected("rollback"), rotateToken: unexpected("rotateToken"),
    delete: unexpected("delete"), ...overrides
  };
}

function summary(overrides: Partial<DeploymentSummary> = {}): DeploymentSummary {
  return {
    id: ID, name: "sample", revision: 3, status: "live", url: "https://served.example", studioUrl: null, message: null, liveRevision: 3,
    revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", ...overrides
  };
}

function revision(number: number): DeploymentRevision {
  return { revision: number, status: "superseded", live: false, message: null, changeMessage: null, createdAt: null, liveAt: null, failedAt: null, bundle: null };
}

function detail(overrides: Partial<DeploymentDetail> = {}): DeploymentDetail {
  // Newest first, the order the client returns them in.
  return { ...summary(), revisions: [revision(2), revision(1)], operation: null, ...overrides };
}

function line(text: string, source: "build" | "runtime" = "runtime"): DeploymentLogEvent {
  return { kind: "line", seq: null, at: "2026-11-02T00:00:00.000Z", line: text, source, revision: 3 };
}

function streaming(events: readonly DeploymentLogEvent[], current: DeploymentDetail = detail()) {
  const asked: { id: string; options: DeploymentLogOptions }[] = [];
  let reads = 0;
  const client = fake({
    find: async (name) => summary({ name }),
    get: async () => { reads += 1; return current; },
    logs: (id, options) => {
      asked.push({ id, options });
      return (async function* () { yield* events; })();
    }
  });
  return { asked, client, reads: () => reads };
}

describe("omega deploy logs: arguments", () => {
  it("takes --build, --runtime and --follow, and refuses them on other verbs", () => {
    expect(parseDeployArgs(["logs", ...FLAGS])).toMatchObject({ action: "logs", target: "control-plane", name: "sample" });
    expect(parseDeployArgs(["logs", ...FLAGS]).logSource).toBeUndefined();
    expect(parseDeployArgs(["logs", ...FLAGS, "--build"]).logSource).toBe("build");
    expect(parseDeployArgs(["logs", ...FLAGS, "--runtime", "--follow"])).toMatchObject({ logSource: "runtime", follow: true });
    expect(() => parseDeployArgs(["logs", ...FLAGS, "--build", "--runtime"])).toThrow("Choose one log: --build or --runtime.");
    expect(() => parseDeployArgs(["logs", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    expect(() => parseDeployArgs(["status", ...FLAGS, "--follow"])).toThrow("--follow is for omega deploy logs.");
    expect(() => parseDeployArgs(["--local-docker", "--build"])).toThrow("--build is for omega deploy logs.");
    expect(parseDeployArgs(["logs", "--local-docker", "--name", "sample"])).toMatchObject({ action: "logs", target: "local-docker", name: "sample" });
  });

  it("is documented in the deploy help", () => {
    const help = deployHelp();
    expect(help).toContain("omega deploy logs --control-plane <url> --token-file <path> --name <name> [--build|--runtime] [--follow] [--json]");
    for (const flag of ["--build", "--runtime", "--follow"]) expect(help).toContain(flag);
    expect(help).toContain("logs: the build and activation log of the revision the last change (deploy, rollback or rotate-token) acted on, else the newest");
    expect(help).not.toContain("the revision being built");
    expect(help).toContain("Exits 1 unless the log ends as complete, container stopped or revision log closed");
  });
});

describe("omega deploy logs: output", () => {
  it("prints the runtime log by default, as text with terminal controls removed", async () => {
    const stream = streaming([line("hello"), line("colour \u001b[31mred\u0007"), { kind: "end", reason: "complete" }]);
    const run = capture();
    expect(await deployLogsCommand(parseDeployArgs(await remote()), run.io, createDeployOutputRedactor(), () => stream.client)).toBe(0);
    expect(stream.asked).toEqual([{ id: ID, options: { source: "runtime", follow: false } }]);
    expect(stream.reads()).toBe(0);
    expect(run.out).toEqual(["hello", "colour [31mred"]);
    expect(run.err).toEqual([]);
  });

  it("pins --build to the revision the last change acted on, else the highest revision number", async () => {
    const newest = streaming([{ kind: "end", reason: "complete" }]);
    await deployLogsCommand(parseDeployArgs(await remote(["--build"])), capture().io, createDeployOutputRedactor(), () => newest.client);
    expect(newest.asked[0]?.options).toEqual({ source: "build", follow: false, revision: 2 });
    const unordered = streaming([{ kind: "end", reason: "complete" }], detail({ revisions: [revision(1), revision(4), revision(3)] }));
    await deployLogsCommand(parseDeployArgs(await remote(["--build"])), capture().io, createDeployOutputRedactor(), () => unordered.client);
    expect(unordered.asked[0]?.options).toEqual({ source: "build", follow: false, revision: 4 });
    const working = streaming([{ kind: "end", reason: "complete" }], detail({
      operation: { action: "deploy", revision: 5, status: "building", message: null, startedAt: null, endedAt: null }
    }));
    await deployLogsCommand(parseDeployArgs(await remote(["--build", "--follow"])), capture().io, createDeployOutputRedactor(), () => working.client);
    expect(working.asked[0]?.options).toEqual({ source: "build", follow: true, revision: 5 });
  });

  it("refuses --build for a deployment with no revisions, before asking for a log", async () => {
    const stream = streaming([], detail({ revisions: [] }));
    await expect(deployLogsCommand(parseDeployArgs(await remote(["--build"])), capture().io, createDeployOutputRedactor(), () => stream.client))
      .rejects.toThrow("has no revision with a build log");
    expect(stream.asked).toEqual([]);
  });

  it("follows with --follow, says on stderr why a log ended, and exits 1 when no log could be read", async () => {
    const stream = streaming([line("one"), { kind: "end", reason: "nothing is running" }]);
    const run = capture();
    expect(await deployLogsCommand(parseDeployArgs(await remote(["--follow"])), run.io, createDeployOutputRedactor(), () => stream.client)).toBe(1);
    expect(stream.asked[0]?.options).toEqual({ source: "runtime", follow: true });
    expect(run.out).toEqual(["one"]);
    expect(run.err).toEqual(["Log ended: nothing is running"]);
  });

  it.each([
    ["complete", 0], ["container stopped", 0], ["revision log closed", 0], ["nothing is running", 1],
    ["The runtime log is unavailable right now: the serving container could not be read to hide its secret values. Try again shortly.", 1]
  ] as const)("exits %j as %i, with --json too", async (reason, code) => {
    for (const extra of [[], ["--json"]]) {
      const stream = streaming([line("one"), { kind: "end", reason }]);
      expect(await deployLogsCommand(parseDeployArgs(await remote(extra)), capture().io, createDeployOutputRedactor(), () => stream.client), extra.join(" ")).toBe(code);
    }
  });

  it("keeps tabs, newlines and other characters as they were in --json, and escapes raw DEL and C1 controls", async () => {
    const text = "\tat handler (app.js:1)\nnext \u001b[31m \u007f \u009b31m";
    const stream = streaming([line(text), { kind: "end", reason: "complete" }]);
    const run = capture();
    expect(await deployLogsCommand(parseDeployArgs(await remote(["--json"])), run.io, createDeployOutputRedactor(), () => stream.client)).toBe(0);
    expect((JSON.parse(run.out[0]!) as { line: string }).line).toBe(text);
    for (const raw of ["\u007f", "\u009b", "\u001b", "\t", "\n"]) expect(run.out[0]!.includes(raw), JSON.stringify(raw)).toBe(false);
    const plain = capture();
    await deployLogsCommand(parseDeployArgs(await remote()), plain.io, createDeployOutputRedactor(), () => streaming([line(text), { kind: "end", reason: "complete" }]).client);
    expect(plain.out).toEqual(["at handler (app.js:1)next [31m  31m"]);
  });

  it("prints one JSON object per event with --json", async () => {
    const stream = streaming([line("one"), { kind: "end", reason: "complete" }]);
    const run = capture();
    expect(await deployLogsCommand(parseDeployArgs(await remote(["--json"])), run.io, createDeployOutputRedactor(), () => stream.client)).toBe(0);
    expect(run.out.map((item) => JSON.parse(item) as unknown)).toEqual([
      { kind: "line", seq: null, at: "2026-11-02T00:00:00.000Z", line: "one", source: "runtime", revision: 3 },
      { kind: "end", reason: "complete" }
    ]);
  });

  it("never prints the token, even when a log line holds it", async () => {
    for (const extra of [[], ["--json"]]) {
      const stream = streaming([line(`Authorization: Bearer ${TOKEN}`), { kind: "end", reason: `stopped ${TOKEN}` }]);
      const run = capture();
      await deployLogsCommand(parseDeployArgs(await remote(extra)), run.io, createDeployOutputRedactor(), () => stream.client);
      expect([...run.out, ...run.err].join("\n")).not.toContain(TOKEN);
      expect([...run.out, ...run.err].join("\n")).toContain("[redacted]");
    }
  });

  it("adds the credential hint when the control plane refuses the token", async () => {
    const client = fake({
      find: async () => summary(),
      logs: () => (async function* (): AsyncGenerator<DeploymentLogEvent> {
        throw new DeploymentClientError("The control plane refused to read the log (HTTP 403): this token may not do that.", { code: "forbidden", httpStatus: 403 });
      })()
    });
    await expect(deployLogsCommand(parseDeployArgs(await remote()), capture().io, createDeployOutputRedactor(), () => client))
      .rejects.toThrow("Check --token-file or OMEGA_CONTROL_PLANE_TOKEN and workspace permissions.");
  });

  it("reads the log route as an event stream through deploy's own dispatch", async () => {
    const view = { id: ID, name: "sample", revision: 3, status: "live", url: null, studioUrl: null, message: null, liveRevision: 3 };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === `${BASE}/workspace/deployments` && init?.method === "GET") return new Response(JSON.stringify({ deployments: [view] }), { headers: { "content-type": "application/json" } });
      if (url.startsWith(`${BASE}/workspace/deployments/${ID}/logs?`) && init?.method === "GET") {
        return new Response(`event: log\ndata: ${JSON.stringify({ at: "t", line: "served", source: "runtime", revision: 3 })}\n\nevent: end\ndata: {"reason":"complete"}\n\n`,
          { headers: { "content-type": "text/event-stream" } });
      }
      throw new Error("Unexpected fixture request");
    });
    const run = capture();
    expect(await deployCommand(await remote(), run.io)).toBe(0);
    expect(run.out).toEqual(["served"]);
    const logCall = fetchSpy.mock.calls.find(([input]) => String(input).includes("/logs?"));
    expect(Object.fromEntries(new URL(String(logCall?.[0])).searchParams)).toEqual({ source: "runtime", follow: "false" });
    expect(new Headers(logCall?.[1]?.headers).get("accept")).toBe("text/event-stream");
  });
});
