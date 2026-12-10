import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  DeploymentControlPlane, DeploymentDetail, DeploymentLogEvent, DeploymentLogOptions, DeploymentRevision, DeploymentSummary
} from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";
import { deployLogsCommand } from "./deploy-logs.js";

// Synthetic fixtures only. Every dispatched request is intercepted; no Docker or real control plane.
const BASE = "https://cp.example/omega";
const TOKEN = "synthetic-row08-management-token";
const ID = "dep-0123456789abcdef";
const FLAGS = ["--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample"];
const MAX = Number.MAX_SAFE_INTEGER;
const INVALID = ["-1", "1.5", "1e2", "0x10", "NaN", "Infinity", "9007199254740992", "", " 1", "+1"];
const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}

async function remote(extra: readonly string[] = [], withToken = true): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-log-controls-"));
  directories.push(dir);
  const file = path.join(dir, "token");
  if (withToken) await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
  return ["logs", "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra];
}

function summary(): DeploymentSummary {
  return {
    id: ID, name: "sample", revision: 3, status: "live", url: "https://served.example", studioUrl: null, message: null,
    liveRevision: 3, revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z"
  };
}

function revision(number: number): DeploymentRevision {
  return { revision: number, status: "superseded", live: false, message: null, changeMessage: null, createdAt: null, liveAt: null, failedAt: null, bundle: null };
}

function detail(overrides: Partial<DeploymentDetail> = {}): DeploymentDetail {
  return { ...summary(), revisions: [revision(1), revision(4), revision(3)], operation: null, ...overrides };
}

function line(text: string): DeploymentLogEvent {
  return { kind: "line", seq: null, at: "t", line: text, source: "runtime", revision: 3 };
}

function streaming(events: readonly DeploymentLogEvent[] = [{ kind: "end", reason: "complete" }], current: DeploymentDetail = detail()) {
  const asked: { id: string; options: DeploymentLogOptions }[] = [];
  const unexpected = () => { throw new Error("Unexpected client method"); };
  const get = vi.fn(async () => current);
  const client: DeploymentControlPlane = {
    create: unexpected, list: unexpected, find: async () => summary(), get, health: unexpected,
    revisions: unexpected, rollback: unexpected, rotateToken: unexpected, delete: unexpected,
    logs: (id, options) => { asked.push({ id, options }); return (async function* () { yield* events; })(); }
  };
  return { client, get, asked };
}

function wire(source: "build" | "runtime") {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (init?.method !== "GET") throw new Error("Unexpected fixture method");
    if (url.href === `${BASE}/workspace/deployments`) {
      return new Response(JSON.stringify({ deployments: [summary()] }), { headers: { "content-type": "application/json" } });
    }
    if (`${url.origin}${url.pathname}` !== `${BASE}/workspace/deployments/${ID}/logs`) throw new Error("Unexpected fixture route");
    return new Response(`event: log\ndata: ${JSON.stringify({ seq: source === "build" ? 8 : null, at: "t", line: `served ${TOKEN}`, source, revision: source === "build" ? 1 : 3 })}\n\nevent: end\ndata: {"reason":"complete"}\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  });
}

describe("row08 deploy log controls", () => {
  it("R08-R01 accepts decimal build revisions in either flag order and equals form", () => {
    for (const value of [1, MAX]) {
      for (const extra of [["--build", "--revision", String(value)], [`--revision=${value}`, "--build"]]) {
        expect(parseDeployArgs(["logs", ...FLAGS, ...extra])).toMatchObject({ logSource: "build", revision: value });
      }
    }
  });

  it("R08-R02 accepts build after zero and safe boundaries in either flag order", () => {
    for (const value of [0, 17, MAX]) {
      for (const extra of [["--build", "--after", String(value)], [`--after=${value}`, "--build"]]) {
        expect(parseDeployArgs(["logs", ...FLAGS, ...extra])).toMatchObject({ logSource: "build", after: value });
      }
    }
  });

  it("R08-R03 accepts runtime tail zero and safe boundaries with default or explicit runtime", () => {
    for (const value of [0, 25, MAX]) {
      for (const extra of [["--tail", String(value)], ["--runtime", `--tail=${value}`], [`--tail=${value}`, "--runtime"]]) {
        expect(parseDeployArgs(["logs", ...FLAGS, ...extra])).toMatchObject({ tail: value });
      }
    }
  });

  it("R08-R04 rejects invalid revision grammar and zero with a numeric diagnostic", () => {
    for (const value of ["0", ...INVALID]) {
      expect(() => parseDeployArgs(["logs", ...FLAGS, "--build", `--revision=${value}`]), value).toThrow("--revision must be a safe integer from 1");
    }
  });

  it("R08-R05 rejects invalid after grammar with a numeric diagnostic", () => {
    for (const value of INVALID) {
      expect(() => parseDeployArgs(["logs", ...FLAGS, "--build", `--after=${value}`]), value).toThrow("--after must be a safe integer from 0");
    }
  });

  it("R08-R06 rejects invalid tail grammar with a numeric diagnostic", () => {
    for (const value of INVALID) {
      expect(() => parseDeployArgs(["logs", ...FLAGS, `--tail=${value}`]), value).toThrow("--tail must be a safe integer from 0");
    }
  });

  it("R08-R07 diagnoses missing numeric flag values", () => {
    for (const flag of ["--revision", "--after", "--tail"]) {
      for (const rest of [[], ["--json"]]) {
        expect(() => parseDeployArgs(["logs", ...FLAGS, flag, ...rest])).toThrow(`${flag} requires a value`);
      }
    }
  });

  it("R08-R08 refuses wrong-source combinations regardless of argument order", () => {
    for (const flag of ["--revision", "--after"]) {
      for (const extra of [[flag, "1"], [flag, "1", "--runtime"], ["--runtime", flag, "1"]]) {
        expect(() => parseDeployArgs(["logs", ...FLAGS, ...extra])).toThrow(`${flag} requires --build`);
      }
    }
    for (const extra of [["--build", "--tail", "0"], ["--tail=0", "--build"]]) {
      expect(() => parseDeployArgs(["logs", ...FLAGS, ...extra])).toThrow("--tail requires runtime logs");
    }
  });

  it("R08-R09 refuses numeric log flags on other verbs before token reads or dispatch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
    const missing = (await remote([], false)).slice(1);
    for (const action of [[], ["bundle"], ["status"], ["teardown"], ["list"], ["revisions"], ["rollback", "2"], ["rotate-token"]]) {
      for (const flag of ["--revision", "--after", "--tail"]) {
        const run = capture();
        // rollback 2 --revision 1 names two different revisions: a rollback refusal, exit 1 like every other rollback refusal.
        const rollbackRevision = action[0] === "rollback" && flag === "--revision";
        expect(await deployCommand([...action, ...missing, flag, "1"], run.io)).toBe(1);
        expect(run.out).toEqual([]);
        expect(run.err.join("\n")).toContain(rollbackRevision ? "omega deploy rollback got revision 2 and --revision 1; give the revision once." : `${flag} is for omega deploy logs.`);
      }
    }
    expect(() => parseDeployArgs(["--local-docker", "--tail", "1"])).toThrow("--tail is for omega deploy logs.");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("R08-R10 refuses wrong-source flags before opening a missing token file", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
    for (const [extra, message] of [
      [["--revision", "1"], "--revision requires --build"],
      [["--after", "0", "--runtime"], "--after requires --build"],
      [["--tail", "0", "--build"], "--tail requires runtime logs"]
    ] as const) {
      const run = capture();
      expect(await deployCommand(await remote(extra, false), run.io)).toBe(1);
      expect(run.out).toEqual([]);
      expect(run.err.join("\n")).toContain(message);
      expect(run.err.join("\n")).not.toContain("ENOENT");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("R08-R11 forwards an explicit older build revision and after without metadata lookup", async () => {
    for (const after of [0, 7, MAX]) {
      const stream = streaming();
      expect(await deployLogsCommand(parseDeployArgs(await remote(["--revision=1", "--after", String(after), "--build", "--follow"])), capture().io, undefined, () => stream.client)).toBe(0);
      expect(stream.get).not.toHaveBeenCalled();
      expect(stream.asked).toStrictEqual([{ id: ID, options: { source: "build", follow: true, revision: 1, after } }]);
    }
  });

  it("R08-R12 forwards runtime tail including zero without build-only keys", async () => {
    for (const tail of [0, 50, MAX]) {
      const stream = streaming();
      expect(await deployLogsCommand(parseDeployArgs(await remote([`--tail=${tail}`])), capture().io, undefined, () => stream.client)).toBe(0);
      expect(stream.get).not.toHaveBeenCalled();
      expect(stream.asked).toStrictEqual([{ id: ID, options: { source: "runtime", follow: false, tail } }]);
    }
  });

  it("R08-R13 keeps automatic revision selection with after alone and omits absent options", async () => {
    const automatic = streaming();
    await deployLogsCommand(parseDeployArgs(await remote(["--build", "--after=0"])), capture().io, undefined, () => automatic.client);
    expect(automatic.get).toHaveBeenCalledOnce();
    expect(automatic.asked).toStrictEqual([{ id: ID, options: { source: "build", follow: false, revision: 4, after: 0 } }]);
    const explicit = streaming([], detail({ revisions: [] }));
    await deployLogsCommand(parseDeployArgs(await remote(["--build", "--revision=1"])), capture().io, undefined, () => explicit.client);
    expect(explicit.get).not.toHaveBeenCalled();
    expect(explicit.asked).toStrictEqual([{ id: ID, options: { source: "build", follow: false, revision: 1 } }]);
  });

  it("R08-R14 sends build revision and after through deployCommand and the real SDK on only two routes", async () => {
    const fetchSpy = wire("build");
    for (const after of [0, 7]) {
      fetchSpy.mockClear();
      const run = capture();
      expect(await deployCommand(await remote(["--build", "--revision=1", `--after=${after}`, "--json"]), run.io)).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(`${BASE}/workspace/deployments`);
      const call = fetchSpy.mock.calls[1]!;
      const url = new URL(String(call[0]));
      expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/workspace/deployments/${ID}/logs`);
      expect(Object.fromEntries(url.searchParams)).toEqual({ source: "build", revision: "1", after: String(after) });
      expect(new Headers(call[1]?.headers).get("accept")).toBe("text/event-stream");
      expect(new Headers(call[1]?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(new Headers(call[1]?.headers).get("last-event-id")).toBeNull();
      expect(run.out.map((text) => JSON.parse(text) as unknown)).toEqual([
        { kind: "line", seq: 8, at: "t", line: "served [redacted]", source: "build", revision: 1 },
        { kind: "end", reason: "complete" }
      ]);
      expect([...run.out, ...run.err].join("\n")).not.toContain(TOKEN);
      expect(run.err).toEqual([]);
    }
  });

  it("R08-R15 sends runtime tail through deployCommand and the real SDK on only two routes", async () => {
    const fetchSpy = wire("runtime");
    for (const tail of [0, 50]) {
      fetchSpy.mockClear();
      const run = capture();
      expect(await deployCommand(await remote(["--runtime", `--tail=${tail}`, "--follow"]), run.io)).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(`${BASE}/workspace/deployments`);
      const call = fetchSpy.mock.calls[1]!;
      const url = new URL(String(call[0]));
      expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/workspace/deployments/${ID}/logs`);
      expect(Object.fromEntries(url.searchParams)).toEqual({ source: "runtime", follow: "true", tail: String(tail) });
      expect(new Headers(call[1]?.headers).get("accept")).toBe("text/event-stream");
      expect(new Headers(call[1]?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(run.out).toEqual(["served [redacted]"]);
      expect([...run.out, ...run.err].join("\n")).not.toContain(TOKEN);
      expect(run.err).toEqual([]);
    }
  });

  it("R08-R16 documents ranges, source constraints and the reconnect gap without removing the old synopsis", async () => {
    const run = capture();
    expect(await deployCommand(["--help", "--all"], run.io)).toBe(0);
    const help = run.out.join("\n");
    for (const text of ["[--revision <n>]", "[--after <sequence>]", "[--tail <n>]", "1..9007199254740991", "0..9007199254740991", "requires --build", "runtime only", "numeric sequence, not a timestamp"]) {
      expect(help).toContain(text);
    }
    expect(help).toContain("[--build|--runtime] [--follow] [--json]");
    expect(help).toContain("of the revision the last change (deploy, rollback or rotate-token) acted on, else the newest");
    expect(help).toContain("lines printed while disconnected are not shown");
  });

  it("R08-C01 preserves default runtime options without undefined keys and human output", async () => {
    const stream = streaming([line("hello"), { kind: "end", reason: "complete" }]);
    const run = capture();
    expect(await deployLogsCommand(parseDeployArgs(await remote()), run.io, undefined, () => stream.client)).toBe(0);
    expect(stream.get).not.toHaveBeenCalled();
    expect(stream.asked).toStrictEqual([{ id: ID, options: { source: "runtime", follow: false } }]);
    expect(run.out).toEqual(["hello"]);
    expect(run.err).toEqual([]);
  });

  it("R08-C02 preserves last-operation revision preference and highest-revision fallback", async () => {
    const operation = { action: "rollback", revision: 2, status: "live", message: null, startedAt: null, endedAt: null } as const;
    for (const [current, selected] of [[detail(), 4], [detail({ operation }), 2]] as const) {
      const stream = streaming(undefined, current);
      await deployLogsCommand(parseDeployArgs(await remote(["--build"])), capture().io, undefined, () => stream.client);
      expect(stream.get).toHaveBeenCalledOnce();
      expect(stream.asked).toStrictEqual([{ id: ID, options: { source: "build", follow: false, revision: selected } }]);
    }
  });

  it("R08-C03 preserves the no-revisions refusal before a default build log request", async () => {
    const stream = streaming([], detail({ revisions: [] }));
    await expect(deployLogsCommand(parseDeployArgs(await remote(["--build"])), capture().io, undefined, () => stream.client))
      .rejects.toThrow("has no revision with a build log");
    expect(stream.asked).toEqual([]);
  });

  it("R08-C04 preserves human and JSON end statuses and credential redaction", async () => {
    for (const [reason, code] of [["complete", 0], ["container stopped", 0], ["revision log closed", 0], ["nothing is running", 1]] as const) {
      for (const json of [false, true]) {
        const stream = streaming([line(`hello ${TOKEN}`), { kind: "end", reason }]);
        const run = capture();
        expect(await deployLogsCommand(parseDeployArgs(await remote(json ? ["--json"] : [])), run.io, undefined, () => stream.client)).toBe(code);
        expect([...run.out, ...run.err].join("\n")).not.toContain(TOKEN);
        if (json) {
          expect(run.out.map((text) => JSON.parse(text) as unknown)).toEqual([line("hello [redacted]"), { kind: "end", reason }]);
          expect(run.err).toEqual([]);
        } else {
          expect(run.out).toEqual(["hello [redacted]"]);
          expect(run.err).toEqual(reason === "complete" ? [] : [`Log ended: ${reason}`]);
        }
      }
    }
  });

  it("R08-C05 preserves rollback positional parsing and other verbs without log controls", () => {
    expect(parseDeployArgs(["rollback", "2", ...FLAGS, "--yes"])).toMatchObject({ action: "rollback", revision: 2, yes: true });
    expect(() => parseDeployArgs(["rollback", "2", "3", ...FLAGS])).toThrow("takes one revision");
    expect(() => parseDeployArgs(["rollback", ...FLAGS])).toThrow("needs the revision");
    for (const action of ["status", "teardown", "list", "revisions", "rotate-token"]) {
      expect(parseDeployArgs([action, ...FLAGS])).toMatchObject({ action, target: "control-plane" });
    }
    expect(() => parseDeployArgs(["logs", ...FLAGS, "--build", "--runtime"])).toThrow("Choose one log");
  });

  it("R08-C06 preserves legacy usage exit codes and refuses delegated verbs without network", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
    const local = capture();
    expect(await deployCommand(["logs", "--local-docker", "--name", "sample"], local.io)).toBe(1);
    expect(local.err.join("\n")).toContain("omega deploy --local-docker");
    for (const action of ["build", "dockerfile", "import", "cron", "frameworks"]) {
      for (const flag of ["--revision", "--after", "--tail"]) {
        const run = capture();
        expect(await deployCommand([action, flag, "1"], run.io)).toBe(action === "frameworks" ? 2 : 1);
        expect(run.out).toEqual([]);
        expect(run.err.length).toBeGreaterThan(0);
      }
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
