import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { RUNS_MAX_AFTER_SECONDS } from "./runs-remote.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";

// The ESM built-in's native export cannot be spied on; retain its real implementation behind a Vitest module.
vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs/promises")>() }));

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-create-token-0123456789";
// Wire fixture: Studio answers a respond-async run start with 202 and the run's view (packages/studio/src/threads/run-start.ts).
const created = { id: "run-new", workflowId: "workflow", status: "queued", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  traceId: "trace", startedAt: "2026-01-01T00:00:00Z", endedAt: null, output: null, supersteps: 0, steps: [], checkpoints: [], threadId: null, entryId: "greet" };
interface Seen { method: string | undefined; url: string; headers: Record<string, string | string[] | undefined>; body: string }
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const root = fileURLToPath(new URL("../../../.omega/runs-create/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: Seen[] = [];
  let body: unknown = created, raw: string | undefined, status = 202;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: Object.hasOwn(req, "method") ? ownField(req, "method") : undefined,
        url: Object.hasOwn(req, "url") ? ownField(req, "url") ?? "" : "", headers: { ...req.headers }, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(raw ?? JSON.stringify(body));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (...args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  const remote = (...args: string[]) => invoke(...args, "--server", url, "--token-file", tokenFile);
  return { dir, tokenFile, url, seen, invoke, remote,
    reply: (value: unknown, code = 202) => { body = value; status = code; }, raw: (value: string) => { raw = value; } };
}

describe("omega runs create", () => {
  it("pins the server's delayed-start maximum", async () => {
    // Duplicated from STUDIO_MAX_AFTER_SECONDS in packages/studio-protocol/src/stream-modes.ts: the CLI does not import it.
    expect(RUNS_MAX_AFTER_SECONDS).toBe(3_155_760_000);
    const source = await readFile(fileURLToPath(new URL("../../studio-protocol/src/stream-modes.ts", import.meta.url)), "utf8");
    expect(source).toContain(`export const STUDIO_MAX_AFTER_SECONDS = 3_155_760_000;`);
  });
  it("posts one respond-async run with entry, input and afterSeconds", async () => {
    const f = await fixture();
    const result = await f.remote("create", "--entry", "greet", "--input", '{"name":"Ada"}', "--after-seconds", "30");
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(result.text).toContain("run-new"); expect(result.text).toContain("queued");
    // RC walk 4 R7: the created line ends with the command that checks this run, with the flags it was created with.
    expect(result.text).toBe(`created run-new  queued  ·  check it: omega runs get run-new --server ${f.url} --token-file ${f.tokenFile}\n`);
    expect(f.seen.length).toBe(1);
    const request = f.seen[0]!;
    expect(request.method).toBe("POST"); expect(request.url).toBe("/studio/v1/runs");
    expect(request.headers.prefer).toBe("respond-async");
    expect(request.headers["content-type"]).toBe("application/json");
    expect(request.headers.authorization === `Bearer ${token}`).toBe(true);
    expect(JSON.parse(request.body)).toEqual({ entry: "greet", input: { name: "Ada" }, afterSeconds: 30 });
  });
  it("sends only entry and input when no delay is given", async () => {
    const f = await fixture();
    const result = await f.remote("create", "--entry", "greet", "--input", '"hi"');
    expect(result.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ entry: "greet", input: "hi" });
  });
  it("starts a stateful run on --thread through the thread's runs route", async () => {
    const f = await fixture();
    const result = await f.remote("create", "--entry", "greet", "--input", "1", "--thread", "thread:one");
    expect(result.code).toBe(0);
    expect(f.seen[0]!.url).toBe("/studio/v1/threads/thread%3Aone/runs");
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ entry: "greet", input: 1 });
  });
  it("reads JSON input from --input-file", async () => {
    const f = await fixture();
    const file = join(f.dir, "input.json"); await writeFile(file, '{"from":"file"}');
    const result = await f.remote("create", "--entry", "greet", "--input-file", file, "--after-seconds", "0");
    expect(result.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ entry: "greet", input: { from: "file" }, afterSeconds: 0 });
  });
  it.each(["oversize", "directory"])("refuses an %s --input-file with exit 2 and no request", async (kind) => {
    const f = await fixture();
    const file = join(f.dir, "input");
    if (kind === "directory") await mkdir(file); else await writeFile(file, `"${"x".repeat(1_048_576)}"`);
    const result = await f.remote("create", "--entry", "greet", "--input-file", file);
    expect(result.code).toBe(2); expect(result.text).toBe("");
    expect(result.err).toContain("regular file of at most 1 MiB"); expect(f.seen.length).toBe(0);
  });
  it(`accepts the maximum delay ${3_155_760_000}`, async () => {
    const f = await fixture();
    const result = await f.remote("create", "--entry", "greet", "--input", "null", "--after-seconds", "3155760000");
    expect(result.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toMatchObject({ afterSeconds: 3_155_760_000 });
  });
  it("prints the created run as masked JSON with --json", async () => {
    const f = await fixture();
    f.reply({ ...created, metadata: { echoed: token, [token]: "key" } });
    const result = await f.remote("create", "--entry", "greet", "--input", "{}", "--json");
    expect(result.code).toBe(0);
    expect(result.text).not.toContain(token);
    const parsed = JSON.parse(result.text) as { store: string; run: Record<string, unknown> };
    expect(parsed.store).toBe(f.url);
    expect(parsed.run).toMatchObject({ id: "run-new", status: "queued" });
    expect(result.text).toContain("[redacted]");
  });
  it.each(["1.5", "-1", "1e3", "0x10", " 5", "5 ", "", "3155760001", "31557600000"])("refuses --after-seconds %j with exit 2 before any file read or request", async (value) => {
    const f = await fixture();
    const reads = vi.spyOn(fsPromises, "readFile");
    const result = await f.remote("create", "--entry", "greet", "--input-file", join(f.dir, "input.json"), "--after-seconds", value);
    expect(result.code).toBe(2); expect(result.text).toBe("");
    expect(result.err).toMatch(/^error: /);
    expect(result.err).toContain(value === "" ? "Missing value for --after-seconds" : "--after-seconds must be a base-10 integer from 0 to 3155760000");
    expect(reads).not.toHaveBeenCalled();
    expect(f.seen.length).toBe(0);
  });
  it.each([
    ["no entry", ["--input", "1"]],
    ["both inputs", ["--entry", "greet", "--input", "1", "--input-file", "x.json"]],
    ["invalid JSON input", ["--entry", "greet", "--input", "{nope"]],
    ["invalid entry id", ["--entry", "../x", "--input", "1"]],
    ["a positional argument", ["run-1", "--entry", "greet", "--input", "1"]],
    ["a list-only option", ["--entry", "greet", "--input", "1", "--limit", "5"]],
    ["a dot-only thread", ["--entry", "greet", "--input", "1", "--thread", ".."]],
  ])("refuses %s with exit 2 before any request", async (_name, args) => {
    const f = await fixture();
    const result = await f.remote("create", ...args);
    expect(result.code).toBe(2); expect(result.text).toBe("");
    expect(result.err).toMatch(/^error: [^\n]+\n$/);
    expect(result.err).not.toContain("support only list and get");
    expect(f.seen.length).toBe(0);
  });
  it.each(["environment", "profile"])("uses the %s connection like runs list", async (source) => {
    const f = await fixture();
    if (source === "environment") { vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile); }
    else {
      createProfile({ name: "active" }); setActiveProfile(process.env, "active");
      const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
      setProfileConnection(process.env, "active", { studioServer: f.url, tokenFile: file }, captureProfileRequester());
    }
    const result = await f.invoke("create", "--entry", "greet", "--input", "1");
    expect(result.code).toBe(0);
    // The check-it command needs no connection flags: it reads the same connection.
    expect(result.text).toBe("created run-new  queued  ·  check it: omega runs get run-new\n");
    expect(f.seen.length).toBe(1);
  });
  it.each([
    ["a lone flag server", (f: { url: string }) => ["--server", f.url]],
    ["a lone flag token file", (f: { tokenFile: string }) => ["--token-file", f.tokenFile]],
  ])("refuses %s with exit 2 before any read or request", async (_name, extra) => {
    const f = await fixture();
    const reads = vi.spyOn(fsPromises, "readFile");
    const result = await f.invoke("create", "--entry", "greet", "--input", "1", ...extra(f as never));
    expect(result.code).toBe(2); expect(result.err).toContain("Supply a complete pair");
    expect(reads).not.toHaveBeenCalled(); expect(f.seen.length).toBe(0);
  });
  it("refuses a flag server mixed with an environment token file", async () => {
    const f = await fixture();
    vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const result = await f.invoke("create", "--entry", "greet", "--input", "1", "--server", f.url);
    expect(result.code).toBe(2); expect(result.err).toContain("Supply a complete pair"); expect(f.seen.length).toBe(0);
  });
  it("is remote-only: without a connection it exits 2 with a one-line usage error", async () => {
    const f = await fixture();
    const result = await f.invoke("create", "--entry", "greet", "--input", "1");
    expect(result.code).toBe(2); expect(result.text).toBe("");
    expect(result.err).toMatch(/^error: [^\n]+\n$/);
    expect(result.err).toContain("runs create");
    expect(f.seen.length).toBe(0);
  });
  it.each([
    ["a non-202 status", (f: Awaited<ReturnType<typeof fixture>>) => f.reply({ error: "busy" }, 409)],
    ["a missing run id", (f: Awaited<ReturnType<typeof fixture>>) => f.reply({ ...created, id: "" })],
    ["an unknown status", (f: Awaited<ReturnType<typeof fixture>>) => f.reply({ ...created, status: "weird" })],
    ["invalid JSON", (f: Awaited<ReturnType<typeof fixture>>) => f.raw("{")],
  ])("exits 1 on %s with nothing on stdout", async (_name, arrange) => {
    const f = await fixture(); arrange(f);
    const result = await f.remote("create", "--entry", "greet", "--input", "1");
    expect(result.code).toBe(1); expect(result.text).toBe(""); expect(result.err).toMatch(/^error: /);
    expect(f.seen.length).toBe(1);
  });
  it("shows the create verb in runs help", async () => {
    expect(RUNS_COMMAND_USAGE.some((line) => line.startsWith("omega runs create --entry <id>") && line.includes("--after-seconds"))).toBe(true);
    const f = await fixture();
    const help = await f.invoke("--help");
    expect(help.text).toContain("omega runs create");
    expect(help.text).toContain("--after-seconds");
  });
  it("sends no Idempotency-Key header unless --idempotency-key is given", async () => {
    const f = await fixture();
    const result = await f.remote("create", "--entry", "greet", "--input", "1");
    expect(result.code).toBe(0); expect(f.seen.length).toBe(1);
    expect(Object.hasOwn(f.seen[0]!.headers, "idempotency-key")).toBe(false);
  });
  it("sends --idempotency-key as the Idempotency-Key header", async () => {
    const f = await fixture();
    const result = await f.remote("create", "--entry", "greet", "--input", "1", "--idempotency-key", "nightly-2026-11-18");
    expect(result).toMatchObject({ code: 0, err: "" }); expect(f.seen.length).toBe(1);
    expect(f.seen[0]!.headers["idempotency-key"]).toBe("nightly-2026-11-18");
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ entry: "greet", input: 1 });
  });
  it("sends the same Idempotency-Key header when the same create is repeated with the same key", async () => {
    const f = await fixture();
    const key = "retry:A~z!0".padEnd(255, "x");
    const first = await f.remote("create", "--entry", "greet", "--input", "1", "--idempotency-key", key);
    const second = await f.remote("create", "--entry", "greet", "--input", "1", "--idempotency-key", key);
    expect(first.code).toBe(0); expect(second.code).toBe(0); expect(f.seen.length).toBe(2);
    expect(f.seen.map((seen) => seen.headers["idempotency-key"])).toEqual([key, key]);
    expect(f.seen[0]!.body).toBe(f.seen[1]!.body);
  });
  it.each([
    ["too long", "k".repeat(256)],
    ["a space", "two words"],
    ["a non-ASCII character", "cl\u00e9"],
    ["a control character", "a\u0007b"],
    ["a reserved batch item key", `batch-${"0".repeat(64)}-1`],
    ["a reserved serve key", "p.v1.mine"],
  ])("refuses an --idempotency-key with %s with exit 2 before any read or request", async (_name, key) => {
    const f = await fixture();
    const reads = vi.spyOn(fsPromises, "readFile");
    const result = await f.remote("create", "--entry", "greet", "--input-file", join(f.dir, "input.json"), "--idempotency-key", key);
    expect(result.code).toBe(2); expect(result.text).toBe("");
    expect(result.err).toMatch(/^error: [^\n]+\n$/);
    expect(result.err).toContain("--idempotency-key");
    expect(reads).not.toHaveBeenCalled();
    expect(f.seen.length).toBe(0);
  });
  it("documents --idempotency-key in the create usage and runs help", async () => {
    expect(RUNS_COMMAND_USAGE.some((line) => line.startsWith("omega runs create --entry <id>") && line.includes("[--idempotency-key <key>]"))).toBe(true);
    const f = await fixture();
    const help = await f.invoke("--help");
    expect(help.text).toContain("--idempotency-key");
    expect(help.text).toMatch(/same --idempotency-key[^\n]*cannot create a second run/);
  });
});

describe("omega runs create: an unreadable flag or environment token file is a usage error", () => {
  const kinds = ["missing", "directory", "not a directory"] as const;
  const cases = (["flag", "environment"] as const).flatMap((source) => kinds.map((kind) => [source, kind] as const));
  it.each(cases)("a %s token file that is %s exits 2 naming its source, never the path, with no request", async (source, kind) => {
    const f = await fixture(), request = vi.spyOn(globalThis, "fetch");
    const file = kind === "missing" ? join(f.dir, "absent-token") : kind === "directory" ? f.dir : join(f.tokenFile, "child");
    const args = ["create", "--entry", "greet", "--input", '{"name":"Ada"}'];
    if (source === "flag") args.push("--server", f.url, "--token-file", file);
    else { vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", file); }
    const result = await f.invoke(...args);
    expect(result.code).toBe(2);
    expect(result.text).toBe("");
    expect(result.err).toBe(`error: Cannot read the token file named by ${source === "flag" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"}.\n`);
    expect(result.err.includes(f.dir)).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });
});

// RC walk R7: the walk had to type --input '"walk question"' and nothing said what plain text does. --input stays JSON; plain
// text is refused with one line saying how to quote it, never echoing what was typed.
describe("omega runs create says --input is JSON and how to pass plain text (RC walk R7)", () => {
  const plainText = "error: omega runs create: --input is JSON. For plain text, quote it as a JSON string: --input '\"<text>\"'. Nothing was created.\n";
  it.each([
    ["one plain word", ["--input", "hello"]],
    ["plain words in one argument", ["--input", "walk question"]],
    ["plain words in two arguments", ["--input", "walk", "question"]],
    ["invalid JSON", ["--input", "{nope"]],
  ])("refuses %s with exit 2, the how-to line and no request", async (_name, input) => {
    const f = await fixture();
    const result = await f.remote("create", "--entry", "agent", ...input);
    expect(result.code).toBe(2); expect(result.text).toBe("");
    expect(result.err).toBe(plainText);
    for (const word of ["hello", "walk", "question", "nope"]) expect(result.err.includes(word)).toBe(false);
    expect(f.seen.length).toBe(0);
  });
  it("still sends a quoted JSON string as the run's input", async () => {
    const f = await fixture();
    const result = await f.remote("create", "--entry", "agent", "--input", '"walk question"');
    expect(result.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ entry: "agent", input: "walk question" });
  });
  it("keeps the other refusals: a positional argument with JSON input, and a non-JSON --input-file", async () => {
    const f = await fixture();
    const positional = await f.remote("create", "--entry", "agent", "--input", '"walk"', "question");
    expect(positional.code).toBe(2); expect(positional.err).toBe("error: Wrong number of remote run arguments.\n");
    const file = join(f.dir, "plain.txt"); await writeFile(file, "walk question");
    const fromFile = await f.remote("create", "--entry", "agent", "--input-file", file);
    expect(fromFile.code).toBe(2); expect(fromFile.err).toBe("error: --input-file must hold JSON, such as '{\"name\": \"Ada\"}'.\n");
    expect(f.seen.length).toBe(0);
  });
  it("runs create --help says --input is JSON and shows a JSON string and an object", async () => {
    const f = await fixture();
    const help = await f.invoke("create", "--help");
    expect(help.code).toBe(0);
    expect(help.text).toContain("omega runs create --entry <id> [--input <json> | --input-file <path>]");
    expect(help.text).toContain(`create is remote-only: it POSTs one background run (Prefer: respond-async) of --entry with --input <json>, the run's input as JSON ('"a question"' for plain text, or '{"name": "Ada"}'), or --input-file JSON (input null when omitted),`);
  });
});
