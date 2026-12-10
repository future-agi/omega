import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const directories: string[] = [], servers: Server[] = [];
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-export-"));
  directories.push(dir);
  const token = path.join(dir, "server-token"), destination = path.join(dir, "records.jsonl");
  await writeFile(token, `${SERVER_TOKEN}\n`, { mode: 0o600 });
  return { dir, token, destination };
}
interface Reply { body: unknown; status?: number }
async function deployment(reply: (url: URL, index: number) => Reply) {
  const seen: Array<{ method: string; url: string; authorization: string | undefined }> = [];
  const server = createServer((req, res) => {
    req.resume();
    seen.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization });
    const response = req.headers.authorization === `Bearer ${SERVER_TOKEN}`
      ? reply(new URL(req.url ?? "/", "http://localhost"), seen.length - 1)
      : { status: 401, body: { error: { code: "unauthorized", message: "no" } } };
    res.writeHead(response.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(response.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const rows = Array.from({ length: 5 }, (_, i) => ({ id: `thread_${i}`, status: "idle", metadata: { text: `line\n${i}` } }));
const target = (url: string, token: string) => ["--url", url, "--token-file", token];
function page(url: URL): Reply {
  const offset = Number(url.searchParams.get("offset")), limit = Number(url.searchParams.get("limit"));
  return { body: { threads: rows.slice(offset, offset + limit) } };
}
const decode = (lines: string[]) => lines.map((line) => JSON.parse(line));

describe("deployment JSONL export", () => {
  it("pages through three filtered pages until a short page and emits valid JSONL", async () => {
    const s = await scratch(), api = await deployment(page), printed = capture();
    expect(await deployCommand(["threads", "export", ...target(api.url, s.token), "--search", "Ada & team", "--status", "idle", "--limit", "2"], printed.io)).toBe(0);
    expect(printed.err).toEqual([]);
    expect(decode(printed.out)).toEqual(rows);
    expect(printed.out).toHaveLength(5);
    expect(printed.out.every((line) => !line.includes("\n"))).toBe(true);
    expect(api.seen).toEqual([0, 2, 4].map((offset) => ({ method: "GET", url: `/studio/v1/threads?search=Ada+%26+team&status=idle&limit=2&offset=${offset}`, authorization: `Bearer ${SERVER_TOKEN}` })));
  });
  it.each([3, 4])("stops at --max %i without requesting another page", async (max) => {
    const s = await scratch(), api = await deployment(page), printed = capture();
    expect(await deployCommand(["threads", "export", ...target(api.url, s.token), "--limit=2", `--max=${max}`], printed.io)).toBe(0);
    expect(decode(printed.out)).toEqual(rows.slice(0, max));
    expect(api.seen).toHaveLength(2);
  });
  it("defaults to 100 per page and a total cap of 10000", async () => {
    const s = await scratch(), api = await deployment(page), printed = capture();
    const args = ["threads", "export", ...target(api.url, s.token)];
    expect(parseDeployDataArgs(args, s.dir, {})).toMatchObject({ max: 10000 });
    expect(await deployCommand(args, printed.io)).toBe(0);
    expect(api.seen.map((request) => request.url)).toEqual(["/studio/v1/threads?limit=100&offset=0"]);
    expect(decode(printed.out)).toEqual(rows);
  });
  it("creates a JSONL file, redacts every record, and never overwrites an existing file", async () => {
    const s = await scratch(), api = await deployment(() => ({ body: { runs: [{ id: "run_a", output: { echo: SERVER_TOKEN, text: "a\n\"b\"\u0085" } }, { id: "run_b" }] } })), printed = capture();
    const args = ["runs", "export", ...target(api.url, s.token), "--out", s.destination, "--format=jsonl"];
    expect(await deployCommand(args, printed.io)).toBe(0);
    const text = await readFile(s.destination, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text).not.toContain(SERVER_TOKEN);
    expect(decode(text.trimEnd().split("\n"))).toEqual([{ id: "run_a", output: { echo: "[redacted]", text: "a\n\"b\"\u0085" } }, { id: "run_b" }]);
    expect(printed.out).toEqual([]);
    const again = capture();
    expect(await deployCommand(args, again.io)).toBe(1);
    expect(await readFile(s.destination, "utf8")).toBe(text);
    expect(api.seen).toHaveLength(1);
    expect(again.err.join("\n")).toContain("0 records written");
  });
  it.each([500, 429])("removes only its partial file after HTTP %i and reports the written count without another request", async (status) => {
    const s = await scratch(), api = await deployment((url, index) => index === 0 ? page(url) : { status, body: { error: { code: "failed", message: `failed ${SERVER_TOKEN}` } } }), printed = capture();
    const keep = path.join(s.dir, "keep.txt");
    await writeFile(keep, "keep");
    expect(await deployCommand(["threads", "export", ...target(api.url, s.token), "--limit", "2", "--out", s.destination], printed.io)).toBe(1);
    await expect(readFile(s.destination)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(keep, "utf8")).toBe("keep");
    expect(printed.out).toEqual([]);
    expect(printed.err.join("\n")).toContain("2 records written");
    expect(printed.err.join("\n")).not.toContain(SERVER_TOKEN);
    expect(api.seen).toHaveLength(2);
  });
  it("retains stdout records on a later failure and reports their count on stderr", async () => {
    const s = await scratch(), api = await deployment((url, index) => index === 0 ? page(url) : { status: 500, body: { error: { code: "failed", message: "failed" } } }), printed = capture();
    expect(await deployCommand(["threads", "export", ...target(api.url, s.token), "--limit", "2"], printed.io)).toBe(1);
    expect(decode(printed.out)).toEqual(rows.slice(0, 2));
    expect(printed.err.join("\n")).toContain("2 records written");
  });
  it("exports a thread's runs with an encoded id and redacts stdout", async () => {
    const s = await scratch(), api = await deployment(() => ({ body: { runs: [{ id: "run_a", note: `echo ${SERVER_TOKEN}` }] } })), printed = capture();
    expect(await deployCommand(["runs", "export", ...target(api.url, s.token), "--thread", "thread:a+b"], printed.io)).toBe(0);
    expect(api.seen.map((request) => request.url)).toEqual(["/studio/v1/threads/thread%3Aa%2Bb/runs"]);
    expect(decode(printed.out)).toEqual([{ id: "run_a", note: "echo [redacted]" }]);
  });
  it("uses saved deployment credentials, not management credentials, after control-plane lookup", async () => {
    const s = await scratch(), api = await deployment(() => ({ body: { runs: [{ id: "run_a" }] } })), printed = capture();
    const management = path.join(s.dir, "management-token");
    await writeFile(management, MANAGEMENT_TOKEN);
    controlPlaneTokenStore(s.dir, BASE, "sample").save(SERVER_TOKEN, "deployment_fixture");
    const summary: DeploymentSummary = { id: "deployment_fixture", name: "sample", revision: 1, status: "live", url: api.url, studioUrl: null, message: null, liveRevision: 1, revisionCount: 1, createdAt: null, updatedAt: null };
    const unexpected = () => { throw new Error("unexpected control-plane method"); };
    const client: DeploymentControlPlane = { create: unexpected, list: unexpected, find: async () => summary, get: unexpected, health: unexpected, logs: unexpected, revisions: unexpected, rollback: unexpected, rotateToken: unexpected, delete: unexpected };
    const connect = vi.fn(() => client);
    expect(await deployDataCommand(["runs", "export", "--control-plane", BASE, "--token-file", management, "--name", "sample", "--project", s.dir], printed.io, createDeployOutputRedactor(), connect)).toBe(0);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(api.seen).toEqual([{ method: "GET", url: "/studio/v1/runs", authorization: `Bearer ${SERVER_TOKEN}` }]);
    expect(decode(printed.out)).toEqual([{ id: "run_a" }]);
  });
  it.each([
    ["threads", "export", "--format", "csv"], ["runs", "export", "--format", "csv"],
    ["threads", "export", "--max", "0"], ["threads", "export", "--max", "1.5"],
    ["threads", "export", "--max", "9007199254740992"], ["threads", "export", "--limit", "1001"],
    ["threads", "export", "--limit", "0"], ["threads", "export", "--status", "bad"],
    ["threads", "export", "extra"], ["threads", "export", "--offset", "1"],
    ["runs", "export", "--thread", "a/b"], ["runs", "export", "--max", "1"],
    ["runs", "export", "--out="], ["runs", "export", "--out", "bad\0name"]
  ])("rejects %j before credentials, file creation or requests", async (...args) => {
    const s = await scratch(), api = await deployment(page), printed = capture(), fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(await deployCommand([...args, ...target(api.url, path.join(s.dir, "absent"))], printed.io)).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(api.seen).toEqual([]);
    expect(printed.err.join("\n")).not.toContain("Could not read --token-file");
  });
  it("refuses an invalid format before creating --out", async () => {
    const s = await scratch(), api = await deployment(page), printed = capture();
    expect(await deployCommand(["threads", "export", ...target(api.url, s.token), "--out", s.destination, "--format", "csv"], printed.io)).toBe(1);
    await expect(readFile(s.destination)).rejects.toMatchObject({ code: "ENOENT" });
    expect(api.seen).toEqual([]);
  });
  it("emits no synthetic row for an empty export", async () => {
    const s = await scratch(), api = await deployment(() => ({ body: { threads: [] } })), printed = capture();
    expect(await deployCommand(["threads", "export", ...target(api.url, s.token)], printed.io)).toBe(0);
    expect(printed.out).toEqual([]);
    expect(api.seen).toHaveLength(1);
  });
  it("rejects malformed record envelopes instead of silently truncating an export", async () => {
    const s = await scratch(), api = await deployment(() => ({ body: { other: [] } })), printed = capture();
    expect(await deployCommand(["runs", "export", ...target(api.url, s.token), "--out", s.destination], printed.io)).toBe(1);
    await expect(readFile(s.destination)).rejects.toMatchObject({ code: "ENOENT" });
    expect(printed.err.join("\n")).toContain("0 records written");
  });
  it("documents both export verbs, format, destination and total cap", () => {
    const help = deployHelp();
    for (const text of ["omega deploy threads export", "omega deploy runs export", "--format jsonl", "--out <new file>", "--max <n>"]) expect(help).toContain(text);
  });
});
