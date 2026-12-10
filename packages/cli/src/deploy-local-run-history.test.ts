import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

// A real loopback server stands in for the deployment's runtime; the record and token are synthetic files. No real Docker:
// OMEGA_DOCKER_BIN names a node script that answers the loopback bearer gate as a local daemon holding the live container
// (its labels, running, its serve port published on 127.0.0.1:<the server's port>), and fails every other call.
const NAME = "sample";
const TOKEN = "Tk3_-" + "a".repeat(38);
const RUNS = Array.from({ length: 5 }, (_x, i) => ({ id: `run-${i}`, workflowId: "w", traceId: "", status: i === 3 ? "failed" : "succeeded",
  createdAt: `2026-11-0${5 - i}T10:00:00Z`, updatedAt: `2026-11-0${5 - i}T10:05:00Z`, lastCheckpointId: null, threadId: i === 4 ? null : `thread-${i}`, entryId: null }));
let root: string, directory: string, server: Server, port: number, seen: { url: string; auth: string | undefined }[], extraRecord: object;

function writeRecord() {
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port, volume: "v",
    studio: false, current: 1, revisions: [{ revision: 1, image: "i", container: "c", createdAt: "2026-11-01T00:00:00Z", status: "live", bundleSha256: "1".repeat(64), contentSha256: "c".repeat(64) }], ...extraRecord }));
}
beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-runs-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "token"), `${TOKEN}\n`, { mode: 0o600 });
  seen = []; extraRecord = {};
  server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", auth: req.headers.authorization });
    const url = new URL(req.url ?? "", "http://x");
    if (req.headers.authorization !== `Bearer ${TOKEN}` || url.pathname !== "/studio/v1/runs") { res.statusCode = 401; res.end("{}"); return; }
    const limit = Number(url.searchParams.get("limit") ?? 1000), offset = Number(url.searchParams.get("offset") ?? 0);
    const runs = RUNS.slice(offset, offset + limit), next = offset + runs.length;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ runs, total: RUNS.length, nextOffset: next < RUNS.length ? next : null }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
  writeRecord();
  fakeDocker();
});
afterEach(async () => { vi.unstubAllEnvs(); await new Promise((done) => server.close(done)); rmSync(root, { recursive: true, force: true }); });
/** The docker the CLI runs: the live container "c" of revision 1, this project's, running, serve port 8080 on 127.0.0.1:<port>. */
function fakeDocker() {
  const bin = path.join(root, "bin"), config = path.join(bin, "docker.json");
  mkdirSync(bin, { recursive: true });
  const labels = { "org.omega.deploy.managed": "local-docker", "org.omega.deploy.prefix": "omega-deploy", "org.omega.deploy.name": NAME,
    "org.omega.deploy.owner": createHash("sha256").update(root).digest("hex"), "org.omega.deploy.revision": "1" };
  writeFileSync(config, JSON.stringify({ container: "c", id: "e".repeat(64), labels, port }));
  writeFileSync(path.join(bin, "docker"), `#!${process.execPath}
const config = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(config)}, "utf8"));
const args = process.argv.slice(2), out = (text) => { process.stdout.write(text + "\\n"); process.exit(0); };
if (args[0] === "context" && args[1] === "inspect") out("unix:///var/run/docker.sock");
if (args[0] === "container" && args[1] === "inspect" && (args.at(-1) === config.container || args.at(-1) === config.id)) {
  out(args[args.indexOf("--format") + 1] === "{{.State.Status}}" ? "running" : JSON.stringify({ id: config.id, labels: config.labels }));
}
if (args[0] === "port" && args[1] === config.id && args[2] === "8080/tcp") out("127.0.0.1:" + config.port);
process.stderr.write("Error: no such object\\n");
process.exit(1);
`, { mode: 0o755 });
  vi.stubEnv("OMEGA_DOCKER_BIN", path.join(bin, "docker"));
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const flags = () => ["--local-docker", "--project", root, "--name", NAME];

describe("omega deploy run-history --local-docker", () => {
  it("RUNS-LOCAL-LIST prints the remote columns, newest first, from the runtime's run index", async () => {
    const run = capture();
    const code = await deployCommand(["run-history", ...flags()], run.io);
    expect(run.err).toEqual([]);
    expect(code).toBe(0);
    expect(run.out[0]).toBe("sample: 5 runs, newest first.");
    expect(run.out[1]).toMatch(/^ {2}ended \(UTC\) +created \(UTC\) +status +replica +run id +thread$/);
    expect(run.out[2]).toMatch(/^ {2}2026-11-05T10:05 +2026-11-05T10:00 +succeeded +0 +run-0 +thread-0$/);
    expect(run.out[5]).toMatch(/failed +0 +run-3 +thread-3$/);
    expect(run.out[6]).toMatch(/run-4 +-$/);
    expect(seen[0]!.url).toContain("/studio/v1/runs?");
    const json = capture();
    expect(await deployCommand(["run-history", ...flags(), "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({ deployment: { name: NAME }, schemaVersion: expect.any(String), nextCursor: null, runs: expect.any(Array) });
  });

  it("RUNS-LOCAL-CURSOR --limit pages with an opaque cursor, --cursor continues, --all follows every page", async () => {
    const first = capture();
    expect(await deployCommand(["run-history", ...flags(), "--limit", "2"], first.io)).toBe(0);
    const more = first.out.find((line) => line.startsWith("More runs: --cursor "))!;
    expect(more).toBeDefined();
    expect(first.out.filter((line) => /run-\d/.test(line))).toHaveLength(2);
    const cursor = more.slice("More runs: --cursor ".length);
    const second = capture();
    expect(await deployCommand(["run-history", ...flags(), "--limit", "2", `--cursor=${cursor}`], second.io)).toBe(0);
    expect(second.out.filter((line) => /run-\d/.test(line)).map((line) => /run-\d/.exec(line)![0])).toEqual(["run-2", "run-3"]);
    const all = capture();
    expect(await deployCommand(["run-history", ...flags(), "--limit", "2", "--all"], all.io)).toBe(0);
    expect(all.out[0]).toBe("sample: 5 runs from 3 pages, newest first.");
    const bad = capture();
    expect(await deployCommand(["run-history", ...flags(), "--cursor", "not-a-cursor"], bad.io)).toBe(1);
  });

  it("RUNS-LOCAL-STOPPED says so and exits 1 when the deployment is stopped or the runtime does not answer", async () => {
    extraRecord = { stopped: { at: "2026-11-02T00:00:00Z" } };
    writeRecord();
    const stopped = capture();
    expect(await deployCommand(["run-history", ...flags()], stopped.io)).toBe(1);
    expect(stopped.err.join("\n")).toMatch(/stopped/);
    extraRecord = {};
    await new Promise((done) => server.close(done));
    const down = capture();
    expect(await deployCommand(["run-history", ...flags()], down.io)).toBe(1);
    expect(down.err.join("\n")).toMatch(/not answering|stopped/);
    server = createServer(); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  });

  it("RUNS-LOCAL-TOKEN-NOT-ON-ARGV sends the deployment token only as a header, and never prints it", async () => {
    const run = capture();
    expect(await deployCommand(["run-history", ...flags(), "--json"], run.io)).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) { expect(request.auth).toBe(`Bearer ${TOKEN}`); expect(request.url).not.toContain(TOKEN); }
    expect(JSON.stringify([run.out, run.err])).not.toContain(TOKEN);
    expect(process.argv.join(" ")).not.toContain(TOKEN);
  });

  it("RUNS-LOCAL-NO-DEPLOYMENT exits 1 naming the missing deployment", async () => {
    const run = capture();
    expect(await deployCommand(["run-history", "--local-docker", "--project", root, "--name", "other"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("No local Docker deployment named other");
  });
});
