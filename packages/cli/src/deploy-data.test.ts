import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeploymentControlPlane, DeploymentSummary } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import { deployDataCommand, parseDeployDataArgs } from "./deploy-data.js";

const SERVER_TOKEN = ["fixture", "deployment", "credential"].join("-");
const MANAGEMENT_TOKEN = ["fixture", "management", "credential"].join("-");
const BASE = "https://cp.example/omega";
const ID = "deployment_fixture";
const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} as NodeJS.ProcessEnv } };
}

async function scratch() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-data-"));
  directories.push(dir);
  const serverToken = path.join(dir, "server-token"), managementToken = path.join(dir, "management-token");
  await writeFile(serverToken, `${SERVER_TOKEN}\n`, { mode: 0o600 });
  await writeFile(managementToken, `${MANAGEMENT_TOKEN}\n`, { mode: 0o600 });
  return { dir, serverToken, managementToken };
}

const thread = (id: string) => ({
  id, status: "idle", name: "Example", entryId: "greet", metadata: {}, runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00.000Z", updatedAt: "2026-11-16T01:00:00.000Z"
});
const threads = { threads: [thread("thread_a"), { ...thread("thread_b"), status: "busy", entryId: null }], total: 2, nextOffset: null };
const run = { id: "run_a", status: "completed", updatedAt: "2026-11-16T01:00:00.000Z", entryId: "greet", threadId: "thread_a", output: { answer: 42 } };
const history = { order: "newest_first", items: [{ runId: "run_a", threadId: "thread_a", checkpoint: { id: "checkpoint_a", values: { count: 2 } } }], before: null };
interface Seen { readonly method: string; readonly url: string; readonly authorization: string | undefined }

async function deployment(body: unknown = threads, status = 200) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    req.resume();
    seen.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization });
    const authorized = req.headers.authorization === `Bearer ${SERVER_TOKEN}`;
    res.writeHead(authorized ? status : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(authorized ? body : { error: { code: "unauthorized", message: "no" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function client(url: string): DeploymentControlPlane {
  const unexpected = (method: string) => () => { throw new Error(`unexpected ${method}`); };
  const summary: DeploymentSummary = {
    id: ID, name: "sample", revision: 1, status: "live", url, studioUrl: null, message: null,
    liveRevision: 1, revisionCount: 1, createdAt: null, updatedAt: null
  };
  return {
    create: unexpected("create"), list: unexpected("list"), find: async () => summary, get: unexpected("get"), health: unexpected("health"),
    logs: unexpected("logs"), revisions: unexpected("revisions"), rollback: unexpected("rollback"), rotateToken: unexpected("rotateToken"), delete: unexpected("delete")
  };
}

const ROUTES: ReadonlyArray<readonly [readonly string[], string, unknown]> = [
  [["threads", "list"], "/studio/v1/threads", threads],
  [["threads", "list", "--search", "Ada & team", "--status", "busy", "--limit", "1000", "--offset", "12"], "/studio/v1/threads?search=Ada+%26+team&status=busy&limit=1000&offset=12", threads],
  [["threads", "get", "thread:a+b"], "/studio/v1/threads/thread%3Aa%2Bb", thread("thread:a+b")],
  [["threads", "history", "thread:a+b", "--limit", "10"], "/studio/v1/threads/thread%3Aa%2Bb/history?limit=10", history],
  [["threads", "history", "thread_a"], "/studio/v1/threads/thread_a/history", history],
  [["runs", "list"], "/studio/v1/runs", { runs: [run] }],
  [["runs", "list", "--thread", "thread:a+b"], "/studio/v1/threads/thread%3Aa%2Bb/runs", { runs: [run] }],
  [["runs", "get", "run:a+b"], "/studio/v1/runs/run%3Aa%2Bb", { ...run, id: "run:a+b" }]
];

describe("omega deploy threads and runs", () => {
  it.each(ROUTES)("dispatches %j with its exact route, deployment bearer and JSON body", async (args, route, body) => {
    const s = await scratch(), api = await deployment(body), printed = capture();
    expect(await deployCommand([...args, "--url", api.url, "--token-file", s.serverToken, "--json"], printed.io)).toBe(0);
    expect(printed.err).toEqual([]);
    expect(printed.out).toHaveLength(1);
    expect(JSON.parse(printed.out[0]!)).toEqual(body);
    expect(api.seen).toEqual([{ method: "GET", url: route, authorization: `Bearer ${SERVER_TOKEN}` }]);
  });

  it.each(ROUTES)("resolves %j through the control plane but sends only the saved deployment bearer", async (args, route, body) => {
    const s = await scratch(), api = await deployment(body), printed = capture();
    controlPlaneTokenStore(s.dir, BASE, "sample").save(SERVER_TOKEN, ID);
    const connect = vi.fn(() => client(api.url));
    expect(await deployDataCommand([...args, "--control-plane", BASE, "--token-file", s.managementToken, "--name", "sample", "--project", s.dir, "--json"], printed.io, createDeployOutputRedactor(), connect)).toBe(0);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(api.seen).toEqual([{ method: "GET", url: route, authorization: `Bearer ${SERVER_TOKEN}` }]);
    expect(JSON.parse(printed.out[0]!)).toEqual(body);
    expect([...printed.out, ...printed.err].join("\n")).not.toContain(MANAGEMENT_TOKEN);
    expect([...printed.out, ...printed.err].join("\n")).not.toContain(SERVER_TOKEN);
  });

  it("prints one row per thread with id, status, updated time and entry", async () => {
    const s = await scratch(), api = await deployment(), printed = capture();
    expect(await deployCommand(["threads", "list", "--url", api.url, "--token-file", s.serverToken], printed.io)).toBe(0);
    expect(printed.out).toEqual([
      "thread_a  idle  2026-11-16T01:00:00.000Z  greet",
      "thread_b  busy  2026-11-16T01:00:00.000Z  -"
    ]);
  });

  it.each([
    [["threads", "get", "thread_a"], thread("thread_a")],
    [["threads", "history", "thread_a"], history],
    [["runs", "get", "run_a"], run]
  ] as const)("prints complete detail or checkpoint rows for %j", async (args, body) => {
    const s = await scratch(), api = await deployment(body), printed = capture();
    expect(await deployCommand([...args, "--url", api.url, "--token-file", s.serverToken], printed.io)).toBe(0);
    expect(printed.out).toEqual([JSON.stringify(args[1] === "history" ? history.items[0] : body)]);
  });

  it("prints a useful empty-list sentence and run rows", async () => {
    const s = await scratch(), empty = await deployment({ threads: [], total: 0, nextOffset: null }), api = await deployment({ runs: [run] });
    const first = capture(), second = capture();
    expect(await deployCommand(["threads", "list", "--url", empty.url, "--token-file", s.serverToken], first.io)).toBe(0);
    expect(first.out).toEqual([`No threads on ${empty.url}.`]);
    expect(await deployCommand(["runs", "list", "--url", api.url, "--token-file", s.serverToken], second.io)).toBe(0);
    expect(second.out).toEqual(["run_a  completed  2026-11-16T01:00:00.000Z  greet"]);
  });

  it("redacts JSON without dropping unknown server fields or changing C1 characters", async () => {
    const s = await scratch();
    const body = { ...thread("thread_a"), name: "name\u0085\u007f", extension: { note: `echo ${SERVER_TOKEN}` } };
    const api = await deployment(body), printed = capture();
    expect(await deployCommand(["threads", "get", "thread_a", "--url", api.url, "--token-file", s.serverToken, "--json"], printed.io)).toBe(0);
    expect(printed.out).toHaveLength(1);
    expect(printed.out[0]).not.toMatch(/[\u007f-\u009f]/);
    expect(printed.out[0]).not.toContain(SERVER_TOKEN);
    expect(JSON.parse(printed.out[0]!)).toMatchObject({ name: body.name, extension: { note: expect.stringContaining("echo ") } });
  });

  it("renders a missing resource through cron's bounded, token-masked errors", async () => {
    const s = await scratch(), api = await deployment({ error: { code: "not_found", message: `Missing run ${SERVER_TOKEN}\u001b` } }, 404), printed = capture();
    expect(await deployCommand(["runs", "get", "missing", "--url", api.url, "--token-file", s.serverToken], printed.io)).toBe(1);
    expect(printed.out).toEqual([]);
    expect(printed.err).toEqual([`${api.url}: Missing run [redacted]`]);
  });

  it("names data routes, not cron routes, when a server lacks the route", async () => {
    const s = await scratch(), api = await deployment({ error: { code: "not_found", message: "route not found" } }, 404), printed = capture();
    expect(await deployCommand(["threads", "list", "--url", api.url, "--token-file", s.serverToken], printed.io)).toBe(1);
    expect(printed.err).toEqual([`${api.url} has no threads routes. Deploy it again with this omega.`]);
  });

  it("documents every verb, both targets and all data filters", () => {
    const help = deployHelp();
    for (const text of ["omega deploy threads list", "omega deploy threads get", "omega deploy threads history", "omega deploy runs list", "omega deploy runs get", "--search <text>", "--status <idle|busy|interrupted|error>", "--limit <n>", "--offset <n>", "--thread <threadId>", "--url <served url>"]) expect(help).toContain(text);
  });
});

describe("deploy data parsing refuses values before opening credentials or sending requests", () => {
  const INVALID: ReadonlyArray<readonly [readonly string[], string]> = [
    [["threads", "get", "a/b"], "id"], [["threads", "get", "a b"], "id"], [["threads", "get", "a\\b"], "id"],
    [["threads", "get", ".."], "id"], [["threads", "get", "a".repeat(201)], "id"], [["threads", "get", ""], "id"],
    [["threads", "history", "a/b"], "id"], [["runs", "get", "a/b"], "id"], [["runs", "list", "--thread", "a/b"], "id"],
    [["threads", "list", "--limit", "0"], "--limit"], [["threads", "list", "--limit", "1001"], "--limit"],
    [["threads", "history", "thread_a", "--limit", "1.5"], "--limit"], [["threads", "list", "--limit", "no"], "--limit"],
    [["threads", "list", "--offset", "-1"], "--offset"], [["threads", "list", "--offset", "9007199254740992"], "--offset"],
    [["threads", "list", "--status", "other"], "--status"], [["threads", "get"], "id"], [["runs", "get"], "id"],
    [["runs", "list", "--limit", "5"], "--limit"], [["threads", "get", "thread_a", "--search", "x"], "--search"],
    [["threads", "list", "--thread", "thread_a"], "--thread"], [["threads", "history", "thread_a", "--offset", "0"], "--offset"],
    [["runs", "history", "run_a"], "takes"], [["threads", "list", "--json=true"], "--json"],
    [["runs", "get", "one", "two"], "two"], [["threads", "list", "--search"], "value"],
    [["threads", "list", "--schedule", "@daily"], "--schedule"]
  ];
  it.each(INVALID)("rejects %j with zero requests even when the token file is missing", async (args, message) => {
    const s = await scratch(), api = await deployment(), printed = capture();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(await deployCommand([...args, "--url", api.url, "--token-file", path.join(s.dir, "absent")], printed.io)).toBe(1);
    expect(printed.err.join("\n")).toContain(message);
    expect(printed.err.join("\n")).not.toContain("Could not read --token-file");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(api.seen).toEqual([]);
  });

  it("does not resolve control-plane targets for a bad id", async () => {
    const printed = capture(), connect = vi.fn(() => client("http://127.0.0.1:9"));
    await expect(deployDataCommand(["runs", "get", "a/b", "--control-plane", BASE, "--token-file", "absent", "--name", "sample"], printed.io, createDeployOutputRedactor(), connect)).rejects.toThrow("id");
    expect(connect).not.toHaveBeenCalled();
  });

  it("accepts equals syntax, a zero offset, boundary limits and every specified status", () => {
    for (const status of ["idle", "busy", "interrupted", "error"]) {
      const parsed = parseDeployDataArgs(["threads", "list", "--search=", `--status=${status}`, "--limit=1", "--offset=0", "--url=http://127.0.0.1:9", "--token-file=fixture", "--project=project"], "/work", {});
      expect(parsed.route).toBe(`/studio/v1/threads?search=&status=${status}&limit=1&offset=0`);
      expect(parsed.target.projectPath).toBe("/work/project");
      expect(parsed.target).toMatchObject({ tokenFile: "/work/fixture" });
      expect(Object.hasOwn(parsed.target, "url")).toBe(true);
    }
    expect(parseDeployDataArgs(["threads", "get", "a".repeat(200), "--url", "http://127.0.0.1:9", "--token-file", "fixture"], "/work", {}).route).toBe(`/studio/v1/threads/${"a".repeat(200)}`);
  });

  it("preserves own target slots and refuses conflicting targets", () => {
    const target = ["--control-plane", BASE, "--token-file", "fixture", "--name", "sample"];
    const parsed = parseDeployDataArgs(["threads", "list", ...target], "/work", {});
    expect(Object.hasOwn(parsed.target, "url")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(parsed.target, "url")).toMatchObject({ value: undefined });
    expect(() => parseDeployDataArgs(["threads", "list", ...target, "--url", "http://127.0.0.1:9"], "/work", {})).toThrow("Choose one");
  });
});
