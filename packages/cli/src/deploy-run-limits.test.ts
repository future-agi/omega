import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPLETION_SPEC } from "./completions-templates.js";
import { deployCommand, deployHelp } from "./deploy-command.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

// Loopback EE control-plane fixture (fetch stub on 127.0.0.1) for the frozen routes in customer-openapi.v1.json
// (hosted deployment run-limits API v1): getWorkspaceDeployment (its runLimits field) and putWorkspaceDeploymentRunLimits.
// No daemon or external network.
const BASE = "http://127.0.0.1:43123/omega", ID = "dep-0123456789abcdef", VERSION = "omega-workspace-deployments/v1";
const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
async function remote(command: readonly string[], flags: readonly string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-run-limits-")); directories.push(dir);
  const file = path.join(dir, "token"), token = randomUUID(); await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { file, token, args: ["run-limits", ...command, "--control-plane", BASE, "--token-file", file, "--name", "sample", ...flags] };
}
type Request = { url: URL; method: string; headers: Headers; body: unknown };
type Reply = { body?: unknown; status?: number };
function record(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: VERSION, request_id: `req_${"0".repeat(32)}`, id: ID, name: "sample", revision: 2, status: "live", url: null, studioUrl: null,
    message: null, liveRevision: 2, revisionCount: 2, createdAt: "2026-11-16T10:00:00.000Z", updatedAt: "2026-11-16T10:05:00.000Z",
    revisions: [], operation: null, ...overrides
  };
}
const ABSENT = Symbol("absent");
function stub(handle: (request: Request) => Reply | undefined = () => undefined, current: unknown = { perReplica: 8, queueDepth: 100 }) {
  const requests: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== new URL(BASE).origin) throw new Error("Unexpected fixture origin");
    const request = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined };
    requests.push(request);
    const route = url.pathname.substring(new URL(BASE).pathname.length), custom = handle(request);
    let reply: Reply;
    if (custom !== undefined) reply = custom;
    else if (route === "/workspace/deployments") reply = { body: { deployments: [{ id: ID, name: "sample", revision: 2, status: "live", url: null, studioUrl: null, message: null, liveRevision: 2 }] } };
    else if (route === `/workspace/deployments/${ID}` && request.method === "GET") reply = { body: record(current === ABSENT ? {} : { runLimits: current }) };
    else if (route === `/workspace/deployments/${ID}/run-limits` && request.method === "PUT") {
      reply = { body: record({ runLimits: (request.body as { runLimits: unknown }).runLimits, accessToken: "omega_dep_secret_never_shown" }) };
    } else throw new Error(`Unexpected fixture route ${request.method} ${route}`);
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return requests;
}
const puts = (requests: readonly Request[]) => requests.filter((request) => request.method === "PUT");
const refuse = (status: number, code: string) => (request: Request): Reply | undefined =>
  request.method === "PUT" ? { status, body: { code, message: `refused: ${code}` } } : undefined;

describe("omega deploy run-limits", () => {
  it("advertises show and set with every option", () => {
    const help = deployHelp();
    for (const text of ["omega deploy run-limits show", "omega deploy run-limits set", "--per-replica <n>", "--queue-depth <n>", "--clear", "--idempotency-key <key>"]) {
      expect(help).toContain(text);
    }
  });

  it("has a deploy help-option source row for every new option and a completion entry", () => {
    for (const option of ["--per-replica", "--queue-depth", "--clear", "--idempotency-key"]) {
      expect(OPTION_SOURCES.some((row) => row.options.includes(option) && (row.families ?? []).includes("deploy")), option).toBe(true);
    }
    const deploy = COMPLETION_SPEC.commands.find((command) => command.name === "deploy");
    expect(deploy?.subcommands?.some((sub) => sub.name === "run-limits")).toBe(true);
  });

  it("show prints one line per limit from the deployment record, reading with the bearer only", async () => {
    const requests = stub(), input = await remote(["show"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(puts(requests)).toHaveLength(0);
    const read = requests.find((request) => request.url.pathname.endsWith(`/workspace/deployments/${ID}`));
    expect(read?.method).toBe("GET");
    expect(read?.headers.get("authorization")).toBe(`Bearer ${input.token}`);
    expect(read?.headers.get("idempotency-key")).toBeNull();
    const text = run.out.join("\n");
    expect(text).toMatch(/per-replica\s+8/);
    expect(text).toMatch(/queue-depth\s+100/);
    expect(text).not.toContain(input.token);
    expect(run.err).toEqual([]);
  });

  it("show prints unset for each limit when the record has none", async () => {
    for (const current of [null, ABSENT]) {
      vi.restoreAllMocks();
      stub(undefined, current); const input = await remote(["show"]), run = capture();
      expect(await deployCommand(input.args, run.io)).toBe(0);
      const text = run.out.join("\n");
      expect(text).toMatch(/per-replica\s+unset/);
      expect(text).toMatch(/queue-depth\s+unset/);
    }
  });

  it("show --json prints the deployment and its limits", async () => {
    stub(); const input = await remote(["show"], ["--json"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(JSON.parse(run.out.join("\n"))).toEqual({ deployment: { id: ID, name: "sample" }, runLimits: { perReplica: 8, queueDepth: 100 } });
  });

  it("show exits 1 with invalid response when the record's limits are out of the contract's bounds", async () => {
    stub(undefined, { perReplica: 0, queueDepth: 1 }); const input = await remote(["show"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/invalid/);
  });

  it("set with no limit option exits 2 before any request", async () => {
    const requests = stub(), input = await remote(["set"], ["--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(2);
    expect(run.err.join("\n")).toMatch(/--per-replica/);
    expect(requests).toHaveLength(0);
  });

  it("set needs --per-replica and --queue-depth together, and --clear alone; each refusal exits 2 before any request", async () => {
    for (const flags of [["--per-replica", "4"], ["--queue-depth", "4"], ["--clear", "--per-replica", "4"], ["--clear", "--queue-depth", "0"]]) {
      vi.restoreAllMocks();
      const requests = stub(), input = await remote(["set"], [...flags, "--yes"]), run = capture();
      expect(await deployCommand(input.args, run.io), flags.join(" ")).toBe(2);
      expect(requests, flags.join(" ")).toHaveLength(0);
    }
  });

  it("set checks every value against the contract's bounds before any request", async () => {
    for (const [perReplica, queueDepth] of [["0", "0"], ["1001", "0"], ["1.5", "0"], ["abc", "0"], ["-1", "0"], ["1", "-1"], ["1", "10001"], ["1", "1e3"], ["1", "0x10"], ["01", "0"]]) {
      vi.restoreAllMocks();
      const requests = stub(), input = await remote(["set"], ["--per-replica", perReplica!, "--queue-depth", queueDepth!, "--yes"]), run = capture();
      expect(await deployCommand(input.args, run.io), `${perReplica} ${queueDepth}`).toBe(2);
      expect(run.err.join("\n")).toMatch(/1 to 1000|0 to 10000/);
      expect(requests).toHaveLength(0);
    }
  });

  it("set without --yes exits 2 and sends nothing", async () => {
    const requests = stub(), input = await remote(["set"], ["--per-replica", "4", "--queue-depth", "10"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("--yes");
    expect(requests).toHaveLength(0);
  });

  it("set sends ONE PUT of the limits with a fresh UUID Idempotency-Key and prints the reply's limits", async () => {
    const requests = stub(), input = await remote(["set"], ["--per-replica", "4", "--queue-depth", "0", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const sent = puts(requests);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url.pathname).toBe(`/omega/workspace/deployments/${ID}/run-limits`);
    expect(sent[0]!.body).toEqual({ runLimits: { perReplica: 4, queueDepth: 0 } });
    expect(sent[0]!.headers.get("idempotency-key")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(sent[0]!.headers.get("authorization")).toBe(`Bearer ${input.token}`);
    const text = run.out.join("\n");
    expect(text).toMatch(/per-replica\s+4/);
    expect(text).toMatch(/queue-depth\s+0/);
    expect(text).not.toContain("omega_dep_secret_never_shown");
    expect(run.err).toEqual([]);
  });

  it("set --clear sends runLimits null with the given --idempotency-key and prints unset", async () => {
    const requests = stub(), input = await remote(["set"], ["--clear", "--idempotency-key", "retry-limits-7", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const sent = puts(requests);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toEqual({ runLimits: null });
    expect(sent[0]!.headers.get("idempotency-key")).toBe("retry-limits-7");
    expect(run.out.join("\n")).toMatch(/per-replica\s+unset/);
  });

  it("set refuses a malformed --idempotency-key with exit 2 before any request", async () => {
    const requests = stub(), input = await remote(["set"], ["--clear", "--idempotency-key", "x".repeat(257), "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("--idempotency-key");
    expect(requests).toHaveLength(0);
  });

  it("set --json prints the masked reply: the deployment and its limits, never the token or an access token", async () => {
    stub(); const input = await remote(["set"], ["--per-replica=16", "--queue-depth=200", "--yes", "--json"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(JSON.parse(text)).toEqual({ deployment: { id: ID, name: "sample", revision: 2, status: "live", liveRevision: 2 }, idempotencyKey: expect.any(String), runLimits: { perReplica: 16, queueDepth: 200 } });
    expect(text).not.toContain(input.token);
    expect(text).not.toContain("omega_dep_secret_never_shown");
  });

  it("an idempotency_conflict exits 1 after one PUT and says to use a new key", async () => {
    const requests = stub(refuse(409, "idempotency_conflict")), run = capture();
    const input = await remote(["set"], ["--per-replica", "4", "--queue-depth", "0", "--idempotency-key", "reused-key", "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(puts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toMatch(/new --idempotency-key/);
  });

  it("a busy or changed deployment (409 fence) exits 1 after one PUT and says what to do next", async () => {
    for (const [code, advice] of [["deployment_busy", /try again/], ["revision_conflict", /run-limits show/], ["deployment_quarantined", /only delete/]] as const) {
      vi.restoreAllMocks();
      const requests = stub(refuse(409, code)), input = await remote(["set"], ["--per-replica", "4", "--queue-depth", "0", "--yes"]), run = capture();
      expect(await deployCommand(input.args, run.io), code).toBe(1);
      expect(puts(requests)).toHaveLength(1);
      expect(run.err.join("\n"), code).toMatch(advice);
    }
  });

  it("a role refusal exits 1 and says only owners and admins change run limits", async () => {
    const requests = stub(refuse(403, "role_forbidden")), input = await remote(["set"], ["--clear", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(puts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toMatch(/owners and admins/);
  });

  it("a validation refusal exits 1 and names the bounds", async () => {
    const requests = stub(refuse(400, "validation")), input = await remote(["set"], ["--per-replica", "4", "--queue-depth", "0", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(puts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toMatch(/1 to 1000/);
  });

  it("a validation refusal of --clear does not name the set bounds", async () => {
    const requests = stub(refuse(400, "validation")), input = await remote(["set"], ["--clear", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(puts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("refused to clear the run limits on sample");
    expect(run.err.join("\n")).not.toMatch(/1 to 1000/);
  });

  it("a set that matches the reply says Set; a replayed key answering other limits says so instead", async () => {
    const plain = capture(); stub();
    expect(await deployCommand((await remote(["set"], ["--per-replica", "4", "--queue-depth", "0", "--yes"])).args, plain.io)).toBe(0);
    expect(plain.out.join("\n")).toContain("Set the run limits on sample:");
    vi.restoreAllMocks();
    const replayed = capture();
    stub((request) => request.method === "PUT" ? { body: record({ runLimits: { perReplica: 9, queueDepth: 5 } }) } : undefined);
    expect(await deployCommand((await remote(["set"], ["--per-replica", "4", "--queue-depth", "0", "--idempotency-key", "k-1", "--yes"])).args, replayed.io)).toBe(0);
    const text = replayed.out.join("\n");
    expect(text).toContain("This --idempotency-key was used before; sample now has these run limits");
    expect(text).not.toContain("Set the run limits");
    expect(text).toMatch(/per-replica\s+9/);
  });

  it("a missing --name exits 2 before any request", async () => {
    const requests = stub(), input = await remote(["show"]), run = capture();
    expect(await deployCommand(input.args.filter((arg) => arg !== "--name" && arg !== "sample"), run.io)).toBe(2);
    expect(requests).toHaveLength(0);
    expect(run.err.join("\n")).toContain("--name");
  });

  it("a server error is never retried", async () => {
    const requests = stub(refuse(500, "internal")), input = await remote(["set"], ["--per-replica", "4", "--queue-depth", "0", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(puts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).not.toContain(input.token);
  });

  it("a refusal that echoes the bearer token never prints it", async () => {
    let token = "";
    const requests = stub((request) => {
      if (request.method !== "PUT") return undefined;
      token = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
      return { status: 500, body: { code: `internal`, message: `bad token ${token}`, error: { code: "internal", message: `token ${token}` } } };
    });
    const input = await remote(["set"], ["--clear", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(puts(requests)).toHaveLength(1);
    expect(token).toBe(input.token);
    expect([...run.out, ...run.err].join("\n")).not.toContain(input.token);
  });

  it("a reply without the contract's shape exits 1 with invalid response", async () => {
    stub((request) => request.method === "PUT" ? { body: { ...record(), schemaVersion: "other/v9", runLimits: null } } : undefined);
    const input = await remote(["set"], ["--clear", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/invalid/);
  });

  it("an unknown verb or option exits 2", async () => {
    for (const command of [["reset"], ["show", "--per-replica", "4"], ["set", "--bogus", "1"]]) {
      vi.restoreAllMocks();
      const requests = stub(), input = await remote(command), run = capture();
      expect(await deployCommand(input.args, run.io), command.join(" ")).toBe(2);
      expect(requests).toHaveLength(0);
    }
  });
});
