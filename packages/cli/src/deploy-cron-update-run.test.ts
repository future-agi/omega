import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import { cronUsage, deployCronCommand, parseDeployCronArgs } from "./deploy-cron.js";
import { ownField } from "./own-fields.js";

interface Seen { method: string; url: string; authorization: string | undefined; body: unknown }
interface Reply { status: number; body?: unknown; raw?: string; location?: string; stall?: boolean }
const directories: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} as NodeJS.ProcessEnv } };
}
async function fixture(reply?: Reply, dev = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-update-run-")); directories.push(dir);
  const token = randomUUID(), tokenFile = path.join(dir, "token"), seen: Seen[] = [];
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8"), method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
      seen.push({ method, url, authorization: ownField(req.headers, "authorization"), body: text === "" ? undefined : JSON.parse(text) as unknown });
      const response: Reply = url === "/studio/v1/info" ? { status: 200, body: { server: { name: dev ? "omega dev" : "omega serve" } } }
        : reply ?? (method === "PATCH" ? { status: 200, body: { id: "cron_a", schedule: "@daily", timezone: "UTC", paused: false } }
          : { status: 202, body: { id: "run_a", threadId: "thread_a", status: "running" } });
      if (ownField(response, "stall")) return;
      const location = ownField(response, "location");
      res.writeHead(response.status, { "content-type": "application/json", ...(location === undefined ? {} : { location }) });
      res.end(ownField(response, "raw") ?? JSON.stringify(ownField(response, "body")));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const target = ["--url", url, "--token-file", tokenFile];
  const run = async (...args: string[]) => {
    const result = capture();
    const code = await deployCommand(["cron", ...args, ...target], result.io);
    return { code, out: result.out, err: result.err };
  };
  // The requests a verb sent, without any /studio/v1/info read: what each test below asserts on.
  const sent = () => seen.filter(item => item.url !== "/studio/v1/info");
  return { dir, token, tokenFile, url, target, seen, sent, run };
}

describe("deploy cron update and run", () => {
  it("patches only the supplied fields, encoding the id as one path segment", async () => {
    const f = await fixture();
    expect(await f.run("update", "cron/a ?", "--schedule", "@daily", "--timezone", "Europe/Berlin", "--input", "null", "--metadata", '{"tag":"new"}', "--pause"))
      .toEqual({ code: 0, out: [`Updated cron cron_a on ${f.url}.`], err: [] });
    expect(f.sent()[0]).toEqual({ method: "PATCH", url: "/studio/v1/crons/cron%2Fa%20%3F", authorization: `Bearer ${f.token}`,
      body: { schedule: "@daily", timezone: "Europe/Berlin", input: null, metadata: { tag: "new" }, paused: true } });
  });
  it.each([
    [["--schedule", "@hourly"], { schedule: "@hourly" }],
    [["--timezone", "UTC"], { timezone: "UTC" }],
    [["--input", "false"], { input: false }],
    [["--input=0"], { input: 0 }],
    [["--input", '""'], { input: "" }],
    [["--input", "[]"], { input: [] }],
    [["--metadata", "{}"], { metadata: {} }],
    [["--pause"], { paused: true }],
    [["--resume"], { paused: false }]
  ] as Array<[string[], unknown]>)("omits all unspecified fields for %j", async (flags, body) => {
    const f = await fixture(); expect((await f.run("update", "cron_a", ...flags)).code).toBe(0);
    expect(f.sent()[0]?.body).toEqual(body);
  });
  it("reads input and metadata @files relative to cwd, without leaking parsed values into text", async () => {
    const f = await fixture(), input = path.join(f.dir, "input.json"), metadata = path.join(f.dir, "metadata.json");
    await writeFile(input, '{"replacement":"private-input"}'); await writeFile(metadata, '{"label":"private-metadata"}');
    const result = await f.run("update", "cron_a", "--input", `@${path.relative(process.cwd(), input)}`, "--metadata", `@${path.relative(process.cwd(), metadata)}`);
    expect(result.code).toBe(0);
    expect(f.sent()[0]?.body).toEqual({ input: { replacement: "private-input" }, metadata: { label: "private-metadata" } });
    expect(result.out.join("\n")).not.toContain("private-");
  });
  describe("bounded JSON file inputs", () => {
    const maxBytes = 1_048_576;
    const cases = ["--input", "--metadata", "--input-file"] as const;
    function fileArgs(flag: typeof cases[number], file: string): string[] {
      return flag === "--input-file" ? ["create", "--schedule", "@daily", flag, file]
        : ["update", "cron_a", flag, `@${file}`];
    }
    it.each(cases)("refuses oversized %s files before fetching", async flag => {
      const f = await fixture(), file = path.join(f.dir, "oversized.json"), fetchSpy = vi.spyOn(globalThis, "fetch");
      // Valid JSON: refusal must be the byte limit, not JSON parsing.
      await writeFile(file, `{}` + " ".repeat(maxBytes));
      const result = await f.run(...fileArgs(flag, file));
      expect(result.code).toBe(2); expect(result.out).toEqual([]);
      expect(result.err.join("")).toContain("1 MiB");
      expect(result.err.join("")).not.toContain(file);
      expect(fetchSpy).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
    });
    it.each(cases)("refuses directory %s inputs before fetching", async flag => {
      const f = await fixture(), fetchSpy = vi.spyOn(globalThis, "fetch");
      const result = await f.run(...fileArgs(flag, f.dir));
      expect(result.code).toBe(2); expect(result.out).toEqual([]);
      expect(result.err.join("")).toContain("regular file");
      expect(fetchSpy).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
    });
    it.skipIf(process.platform === "win32").each(cases)("refuses FIFO %s inputs without blocking", async flag => {
      const f = await fixture(), file = path.join(f.dir, "input.fifo"), fetchSpy = vi.spyOn(globalThis, "fetch");
      execFileSync("mkfifo", [file], { timeout: 1000 });
      const result = await f.run(...fileArgs(flag, file));
      expect(result.code).toBe(2); expect(result.out).toEqual([]);
      expect(result.err.join("")).toContain("regular file");
      expect(fetchSpy).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
    }, 5000);
    it.each(cases)("accepts %s JSON files at exactly 1 MiB", async flag => {
      const f = await fixture(), file = path.join(f.dir, "limit.json");
      await writeFile(file, `{}` + " ".repeat(maxBytes - 2));
      const result = await f.run(...fileArgs(flag, file));
      expect(result.code).toBe(0); expect(result.err).toEqual([]);
      expect(f.sent()[0]?.body).toEqual(flag === "--metadata" ? { metadata: {} }
        : flag === "--input-file" ? { schedule: "@daily", input: {} } : { input: {} });
    });
    it.each(cases)("keeps %s read errors terminal-safe without echoing the path", async flag => {
      const f = await fixture(), file = path.join(f.dir, "missing-\u001b[31m-private.json"), fetchSpy = vi.spyOn(globalThis, "fetch");
      const result = await f.run(...fileArgs(flag, file));
      expect(result.code).toBe(2); expect(result.out).toEqual([]);
      expect(result.err.join("")).not.toContain("private");
      expect(result.err.join("")).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(fetchSpy).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
    });
  });
  const invalid: string[][] = [
    ["update", "cron_a"], ["update", "--pause"], ["update", "", "--pause"], ["run"], ["run", ""],
    ["update", "cron_a", "--pause", "--resume"], ["update", "cron_a", "--resume", "--pause"],
    ["update", "cron_a", "--schedule", "invalid"], ["update", "cron_a", "--timezone", "Mars/Olympus"],
    ["update", "cron_a", "--metadata", "null"], ["update", "cron_a", "--metadata", "[]"],
    ["update", "cron_a", "--metadata", "false"], ["update", "cron_a", "--metadata", "oops"],
    ["update", "cron_a", "--input", "oops"], ["update", "cron_a", "--input", "@"],
    ["update", "cron_a", "--input", "@/no-such-cron-file/input.json"],
    ["update", "cron_a", "--metadata", "@/no-such-cron-file/metadata.json"],
    ["update", "cron_a", "--schedule"], ["update", "cron_a", "--pause=true"],
    ["update", "cron_a", "--input-file", "x"], ["update", "cron_a", "--entry", "greet"],
    ["update", "cron_a", "--thread", "t"], ["update", "cron_a", "--yes"],
    ["run", "cron_a", "--input", "{}"], ["run", "cron_a", "--metadata", "{}"],
    ["run", "cron_a", "--schedule", "@daily"], ["run", "cron_a", "--timezone", "UTC"],
    ["run", "cron_a", "--pause"], ["run", "cron_a", "--resume"], ["run", "cron_a", "--yes"],
    ["run", "cron_a", "another"], ["run", "cron_a", "--timeout", "0"], ["run", "cron_a", "--bogus"]
  ];
  it.each(invalid.map(args => [args] as const))("returns usage code 2 without fetching for %j", async args => {
    const f = await fixture(), fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await f.run(...args);
    expect(result.code).toBe(2); expect(result.err.length).toBeGreaterThan(0); expect(result.out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
  });
  it("refuses malformed file JSON and non-object metadata before fetching", async () => {
    const f = await fixture(), file = path.join(f.dir, "bad.json"), fetchSpy = vi.spyOn(globalThis, "fetch");
    await writeFile(file, "secret-invalid-json");
    for (const flag of ["--input", "--metadata"]) {
      const result = await f.run("update", "cron_a", flag, `@${file}`);
      expect(result.code).toBe(2); expect(result.err.join("\n")).not.toContain("secret-invalid-json");
    }
    await writeFile(file, "[]"); expect((await f.run("update", "cron_a", "--metadata", `@${file}`)).code).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it.each([[], ["--url", "http://served.example", "--token-file", "unused"], ["--url", "https://served.example"],
    ["--control-plane", "https://cp.example", "--token-file", "unused"],
    ["--url", "https://served.example", "--token-file", "unused", "--control-plane", "https://cp.example"]].map(target => [target] as const))("refuses invalid targets %j without fetching", async target => {
    const fetchSpy = vi.spyOn(globalThis, "fetch"), result = capture();
    expect(await deployCommand(["cron", "run", "cron_a", ...target], result.io)).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("starts a run without a body, prints its run and thread ids, and does not mutate the cron", async () => {
    const f = await fixture(), result = await f.run("run", "cron/a");
    expect(result).toEqual({ code: 0, out: [`Started run run_a on ${f.url}.`, "  Thread          thread_a"], err: [] });
    expect(f.sent()[0]).toEqual({ method: "POST", url: "/studio/v1/crons/cron%2Fa/run", authorization: `Bearer ${f.token}`, body: undefined });
    expect(f.sent()).toHaveLength(1);
  });
  it.each([undefined, null])("omits absent or null thread id %j", async threadId => {
    const f = await fixture({ status: 202, body: { id: "run_a", ...(threadId === undefined ? {} : { threadId }) } });
    expect((await f.run("run", "cron_a")).out).toEqual([`Started run run_a on ${f.url}.`]);
  });
  it.each(["update", "run"])("%s JSON is one line and preserves the server object", async verb => {
    const body = { id: verb === "run" ? "run_a" : "cron_a", threadId: "thread_a", status: "running" };
    const f = await fixture({ status: verb === "run" ? 202 : 200, body });
    const result = await f.run(verb, "cron_a", ...(verb === "update" ? ["--resume"] : []), "--json");
    expect(result).toEqual({ code: 0, out: [JSON.stringify(body)], err: [] });
  });
  it.each([
    [404, "cron_not_found", "No cron has that id."], [400, "invalid_cron", "Invalid schedule."],
    [409, "cron_run_unavailable", "Run now is not available for a cron that deletes each run's thread when the run completes."],
    [403, "forbidden", "Run creation refused."], [401, "unauthorized", "Token refused."]
  ] as Array<[number, string, string]>)("shows status %i server code and message", async (status, code, message) => {
    const f = await fixture({ status, body: { error: { code, message } } });
    for (const verb of ["update", "run"]) {
      const result = await f.run(verb, "cron_a", ...(verb === "update" ? ["--pause"] : []));
      expect(result.code).toBe(1); expect(result.err.join("\n")).toContain(code); expect(result.err.join("\n")).toContain(message);
      expect(result.out).toEqual([]);
    }
  });
  it("sanitizes error codes/messages and redacts the deployment token", async () => {
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: {
      code: `invalid_cron\u001b${f.token}`, message: `bad\n${f.token}\u009b`
    } }), { status: 400 }));
    const result = await f.run("run", "cron_a");
    expect(result.code).toBe(1); expect(result.err.join("")).toContain("invalid_cron");
    expect(result.err.join("")).not.toContain(f.token); expect(result.err.join("")).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });
  it("sanitizes successful run ids and escapes JSON controls", async () => {
    const body = { id: "run_\u001bx", threadId: "thread_\u0085x" }, f = await fixture({ status: 202, body });
    const text = await f.run("run", "cron_a"); expect(text.out.join("")).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    const json = await f.run("run", "cron_a", "--json"); expect(JSON.parse(json.out[0]!)).toEqual(body);
    expect(json.out[0]).not.toMatch(/[\u007f-\u009f]/);
  });
  it.each([null, [], {}, { runId: "wrong-field" }, { id: 7 }, { id: "" }, { id: "run_a", threadId: 7 }].map(body => [body] as const))("refuses malformed run replies %j", async body => {
    const f = await fixture({ status: 202, body }); expect((await f.run("run", "cron_a")).code).toBe(1);
  });
  it("refuses malformed update success and non-JSON failures", async () => {
    const f = await fixture({ status: 200, body: null }); expect((await f.run("update", "cron_a", "--pause")).code).toBe(1);
    const bad = await fixture({ status: 500, raw: "private invalid response" });
    const result = await bad.run("run", "cron_a"); expect(result.code).toBe(1); expect(result.err.join("")).toContain("500");
    expect(result.err.join("")).not.toContain("private invalid response");
  });
  it("refuses redirects without forwarding the token", async () => {
    const elsewhere = await fixture(), f = await fixture({ status: 307, location: elsewhere.url, body: {} });
    const result = await f.run("run", "cron_a"); expect(result.code).toBe(1); expect(result.err.join("")).toContain("redirect");
    expect(elsewhere.seen).toEqual([]);
  });
  it("caps responses and times out stalled runs", async () => {
    const f = await fixture({ status: 202, body: { id: "run_a", padding: "x".repeat(1_100_000) } });
    expect((await f.run("run", "cron_a")).err.join("")).toContain("1 MiB");
    const stalled = await fixture({ status: 202, stall: true });
    const result = await stalled.run("run", "cron_a", "--timeout", "1"); expect(result.code).toBe(1); expect(result.err.join("")).toContain("in time");
  });
  it("update and run on omega dev send their request and print the result, as on omega serve", async () => {
    // omega dev serves omega serve's cron routes (serveDevRoutes), so it is called exactly as omega serve is.
    const f = await fixture(undefined, true);
    expect(await f.run("update", "cron_a", "--pause")).toEqual({ code: 0, out: [`Updated cron cron_a on ${f.url}.`], err: [] });
    expect(await f.run("run", "cron_a")).toEqual({ code: 0, out: [`Started run run_a on ${f.url}.`, "  Thread          thread_a"], err: [] });
    expect(f.seen.map(item => [item.method, item.url, item.body])).toEqual([
      ["PATCH", "/studio/v1/crons/cron_a", { paused: true }], ["POST", "/studio/v1/crons/cron_a/run", undefined]
    ]);
    expect(f.seen.every(item => item.authorization === `Bearer ${f.token}`)).toBe(true);
  });
  it("uses the saved deployment credential and compact JSON with control-plane targeting", async () => {
    const f = await fixture(), base = "https://cp.example/omega", id = "dep-cron-update-run";
    const managementToken = path.join(f.dir, "management-token"); await writeFile(managementToken, `${randomUUID()}\n`);
    controlPlaneTokenStore(f.dir, base, "sample").save(f.token, id);
    const summary: DeploymentSummary = { id, name: "sample", revision: 1, status: "live", url: f.url, studioUrl: null, message: null,
      liveRevision: 1, revisionCount: 1, createdAt: null, updatedAt: null };
    const unexpected = () => { throw new Error("unexpected control-plane operation"); };
    const client: DeploymentControlPlane = { create: unexpected, list: unexpected, find: async () => summary, get: unexpected, health: unexpected,
      logs: unexpected, revisions: unexpected, rollback: unexpected, rotateToken: unexpected, delete: unexpected };
    for (const verb of ["update", "run"]) {
      const result = capture();
      expect(await deployCronCommand([verb, "cron_a", ...(verb === "update" ? ["--resume"] : []), "--control-plane", base, "--name", "sample",
        "--token-file", managementToken, "--project", f.dir, "--json"], result.io, createDeployOutputRedactor(), () => client)).toBe(0);
      expect(result.out).toHaveLength(1); expect(result.out[0]).not.toContain("\n"); expect(result.out[0]).not.toContain(f.token);
    }
    expect(f.seen.map(item => item.authorization)).toEqual([`Bearer ${f.token}`, `Bearer ${f.token}`]);
    expect(f.seen.map(item => item.method)).toEqual(["PATCH", "POST"]);
  });
  it("keeps parser fields and documents replacement semantics and both verbs", () => {
    const parsed = parseDeployCronArgs(["update", "cron_a", "--url", "https://served.example", "--token-file", "token", "--resume"]);
    expect(parsed.verb).toBe("update"); expect(parsed.cronId).toBe("cron_a");
    expect(cronUsage("update")).toContain("replace"); expect(cronUsage("run")).toContain("omega deploy cron run");
    expect(deployHelp()).toContain("omega deploy cron update"); expect(deployHelp()).toContain("omega deploy cron run");
    expect(deployHelp()).toContain("replace");
  });
});
