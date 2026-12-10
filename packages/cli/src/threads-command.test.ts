import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as profileTokens from "./profile-token-file.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { threadsCommand } from "./threads-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});
const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "task-3100-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
const controls = "\u001b\u0085\u2028\u2029\u202e\u2066";
const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
const thread = { id: "thread-1", entryId: null, name: "Example", metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-17T00:00:00Z", updatedAt: "2026-11-17T00:00:00Z" };
interface Reply { status?: number; body?: unknown; raw?: string; location?: string; stall?: "headers" | "body"; reflect?: boolean }
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture(reply: Reply = {}) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_THREADS_SERVER", undefined); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); createProfile({ name: "other" }); setActiveProfile(process.env, "active");
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, profileToken, { mode: 0o600 });
  await writeFile(envFile, envToken, { mode: 0o644 }); await writeFile(flagFile, flagToken, { mode: 0o644 });
  const seen: { method: string; url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const method = Object.hasOwn(req, "method") ? ownField(req, "method") ?? "" : "";
    const url = Object.hasOwn(req, "url") ? ownField(req, "url") ?? "" : "";
    const authorization = Object.hasOwn(req.headers, "authorization") ? ownField(req.headers, "authorization") : undefined;
    seen.push({ method, url, authorization });
    const stall = Object.hasOwn(reply, "stall") ? ownField(reply, "stall") : undefined;
    if (stall === "headers") return;
    const token = authorization?.slice("Bearer ".length) ?? "";
    const reflected = Object.hasOwn(reply, "reflect") && ownField(reply, "reflect") === true;
    const row = reflected ? { ...thread, name: token, metadata: { [token]: token, [encodeURIComponent(token)]: token, sibling: "discarded", [controls]: "discarded" } } : thread;
    const body = Object.hasOwn(reply, "body") ? ownField(reply, "body")
      : url.includes("/threads/thread-1") ? row : { threads: [row], total: 1, nextOffset: null };
    const location = Object.hasOwn(reply, "location") ? ownField(reply, "location") : undefined;
    res.writeHead((Object.hasOwn(reply, "status") ? ownField(reply, "status") : undefined) ?? 200,
      { "content-type": "application/json", ...(location ? { location } : {}) });
    if (stall === "body") { res.write("{"); return; }
    res.end((Object.hasOwn(reply, "raw") ? ownField(reply, "raw") : undefined) ?? JSON.stringify(body));
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requester = captureProfileRequester();
  const connection = (file = tokenFile) => setProfileConnection(process.env, "active", { studioServer: url, tokenFile: file }, requester);
  connection();
  const run = async (...args: string[]) => {
    let text = "", stderr = "";
    const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
    try {
      const code = await threadsCommand(args, { stdout: (chunk) => { text += chunk; } });
      if (code !== 0) expect(text, "failure leaves stdout empty").toBe("");
      return { code, text, stderr };
    } finally { err.mockRestore(); }
  };
  const fetcher = vi.spyOn(globalThis, "fetch");
  return { dir, tokenFile, envFile, flagFile, url, seen, run, connection, requester, fetcher };
}
const actions = ["list", "get"] as const;
const argsFor = (action: typeof actions[number]): string[] => action === "list" ? [action] : [action, thread.id];

const summary = { id: thread.id, status: thread.status, createdAt: thread.createdAt, updatedAt: thread.updatedAt, metadataKeys: [] };

describe("omega threads", () => {
  it("uses direct HTTP without a studio-protocol import", async () => {
    const source = await readFile(new URL("./threads-command.ts", import.meta.url), "utf8");
    expect(source).not.toContain("studio-protocol");
    expect(source).not.toContain("StudioClient");
  });
  it.each(["", "/", "/prefix", "/prefix/", "/prefix/studio/v1", "/prefix/studio/v1/"])("appends the API path once for base %s and encodes the ID", async (base) => {
    const id = "thread:one", f = await fixture({ body: { ...thread, id } });
    const result = await f.run("get", id, "--server", `${f.url}${base}`, "--token-file", f.flagFile);
    expect(result.code).toBe(0);
    expect(f.seen[0]?.url).toBe(`${base.startsWith("/prefix") ? "/prefix" : ""}/studio/v1/threads/thread%3Aone`);
    expect(f.fetcher).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({
      method: "GET", redirect: "manual", headers: { authorization: `Bearer ${flagToken}`, accept: "application/json" }, signal: expect.any(AbortSignal)
    }));
  });
  it.each(actions)("prints only safe summary fields for %s, never metadata values or extra fields", async (action) => {
    const row = { ...thread, name: "private-name", metadata: { apiKey: "private-value", nested: { secret: "nested-secret" } }, extra: "private-extra", runs: ["private-run"] };
    const f = await fixture({ body: action === "get" ? row : { threads: [row], total: 1, nextOffset: null, extra: "private-envelope" } });
    for (const json of [false, true]) {
      const result = await f.run(...argsFor(action), ...(json ? ["--json"] : []));
      expect(result.code).toBe(0);
      for (const secret of ["private-name", "private-value", "nested-secret", "private-extra", "private-run", "private-envelope"]) expect(result.text).not.toContain(secret);
      expect(result.text).toContain("apiKey"); expect(result.text).toContain(thread.createdAt);
      if (json) expect(JSON.parse(result.text)).toEqual(action === "get" ? { ...summary, metadataKeys: ["apiKey", "nested"] }
        : { threads: [{ ...summary, metadataKeys: ["apiKey", "nested"] }], total: 1, nextOffset: null });
    }
  });
  it.each([{ total: 2, nextOffset: null }, { total: 3, nextOffset: 2 }])("recomputes pagination when the server ignores the requested limit %#", async ({ total, nextOffset }) => {
    const f = await fixture({ body: { threads: [thread, { ...thread, id: "thread-2" }], total, nextOffset } });
    const result = await f.run("list", "--limit", "1", "--json");
    expect(result.code).toBe(0); expect(JSON.parse(result.text)).toEqual({ threads: [summary], total, nextOffset: 1 });
    expect(f.seen[0]?.url).toBe("/studio/v1/threads?limit=1");
  });
  it.each([{ total: 1, nextOffset: null }, { total: 2, nextOffset: 1 }])("preserves server pagination without client truncation %#", async ({ total, nextOffset }) => {
    const f = await fixture({ body: { threads: [thread], total, nextOffset } });
    const result = await f.run("list", "--limit", "1", "--json");
    expect(result.code).toBe(0); expect(JSON.parse(result.text)).toEqual({ threads: [summary], total, nextOffset });
  });
  it.each(actions)("rejects malformed status arrays for %s", async (action) => {
    const row = { ...thread, status: ["idle"] };
    const f = await fixture({ body: action === "get" ? row : { threads: [row], total: 1, nextOffset: null } });
    expect(await f.run(...argsFor(action), "--json")).toEqual({ code: 1, text: "", stderr: "error: request_failed: Invalid thread response.\n" });
  });
  it.each([{ createdAt: undefined }, { createdAt: "not-a-date" }, { updatedAt: 123 }, { metadata: [] }, { status: "unknown" }, { id: "other-thread" }])("rejects malformed get summaries %#", async (override) => {
    const f = await fixture({ body: { ...thread, ...override } });
    expect((await f.run("get", thread.id, "--json")).code).toBe(1);
  });
  it.each(["total", "nextOffset"])("requires own %s independently", async (key) => {
    const f = await fixture(), parse = JSON.parse.bind(JSON);
    const answer: Record<string, unknown> = { threads: [thread], total: 1, nextOffset: null };
    const inherited = { [key]: answer[key] }; delete answer[key];
    vi.spyOn(JSON, "parse").mockImplementation((text: string) => text.includes('"threads"')
      ? Object.assign(Object.create(inherited), answer) as unknown : parse(text));
    expect((await f.run("list")).stderr).toBe("error: request_failed: Invalid thread response.\n");
  });
  it("shows both verbs and connection sources without HTTP", async () => {
    const f = await fixture();
    for (const args of [[], ["help"], ["--help"], ["list", "--help"], ["get", "-h"]]) {
      const result = await f.run(...args); expect(result.code).toBe(0);
      expect(result.text).toContain("omega threads list [--limit <n>] [--json] [--server <url>] [--token-file <path>]");
      expect(result.text).toContain("omega threads get <threadId> [--json] [--server <url>] [--token-file <path>]");
      expect(result.text).toContain("OMEGA_THREADS_TOKEN_FILE");
      expect(result.text).toContain("matched pairs"); expect(result.text).toContain("flags, then");
      expect(result.text).toContain("OMEGA_THREADS_SERVER"); expect(result.text).toContain("active profile");
    }
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  describe.each(actions)("%s connections", (action) => {
    it.each(["profile", "env", "flag"])("uses %s connection and redacts human and JSON output", async (source) => {
      const f = await fixture({ reflect: true }), flags: string[] = [];
      if (source !== "profile") { vi.stubEnv("OMEGA_THREADS_SERVER", `${f.url}/env/studio/v1/`); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.envFile); }
      if (source === "flag") flags.push("--server", `${f.url}/flag`, "--token-file", f.flagFile);
      const token = source === "profile" ? profileToken : source === "env" ? envToken : flagToken;
      for (const json of [false, true]) {
        const result = await f.run(...argsFor(action), ...flags, ...(json ? ["--json"] : []));
        expect(result.code).toBe(0); expect(result.text).not.toContain(token); expect(result.text).toContain("[redacted]");
        expect(regExpTest(/[\u001b\u0085\u2028\u2029\u202e\u2066]/u, result.text)).toBe(false);
        const keys = ["[redacted]", "sibling", controls];
        if (json) expect(JSON.parse(result.text)).toEqual(action === "get" ? { ...summary, metadataKeys: keys }
          : { threads: [{ ...summary, metadataKeys: keys }], total: 1, nextOffset: null });
        // The list table's own redaction test is in "omega threads list: the walk 2 table (T1)".
        else if (action === "get") expect(result.text).toContain('"metadataKeys":["[redacted]","sibling","\\u001b\\u0085\\u2028\\u2029\\u202e\\u2066"]');
      }
      const prefix = source === "profile" ? "" : `/${source}`;
      expect(f.seen).toEqual(Array.from({ length: 2 }, () => ({ method: "GET", url: `${prefix}/studio/v1/threads${action === "get" ? "/thread-1" : ""}`, authorization: `Bearer ${token}` })));
    });
    it.each(["env", "flag"])("T1-1 refuses a %s server without its own token even at the profile URL", async (source) => {
      const f = await fixture();
      if (source === "env") vi.stubEnv("OMEGA_THREADS_SERVER", f.url);
      const result = await f.run(...argsFor(action), ...(source === "flag" ? ["--server", f.url] : []));
      expect(result.code).toBe(2); expect(result.stderr).toContain("--token-file"); expect(result.text).not.toContain(profileToken);
      expect(f.fetcher).not.toHaveBeenCalled();
    });
    it.each(["env", "flag"])("unknown profile does not break complete %s authentication", async (source) => {
      const f = await fixture(); vi.stubEnv("OMEGA_PROFILE", "unknown");
      if (source === "env") { vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.envFile); }
      expect((await f.run(...argsFor(action), ...(source === "flag" ? ["--server", f.url, "--token-file", f.flagFile] : []))).code).toBe(0);
      expect(f.seen[0]?.authorization).toBe(`Bearer ${source === "flag" ? flagToken : envToken}`);
    });
    it.each([
      ["profile", "env"], ["profile", "flag"], ["env", "profile"], ["flag", "profile"], ["env", "flag"], ["flag", "env"]
    ])("refuses mixed %s server and %s token before reads", async (server, tokenSource) => {
      const other = await fixture(), f = await fixture(), flags: string[] = [];
      if (server === "env") vi.stubEnv("OMEGA_THREADS_SERVER", other.url);
      if (server === "flag") flags.push("--server", other.url);
      if (tokenSource === "env") vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.envFile);
      if (tokenSource === "flag") flags.push("--token-file", f.flagFile);
      const read = vi.mocked(fs.readFile).mockClear(), profileRead = vi.spyOn(profileTokens, "readProfileTokenFile");
      const result = await f.run(...argsFor(action), ...flags);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("--server and --token-file");
      expect(result.stderr).toContain("OMEGA_THREADS_SERVER and OMEGA_THREADS_TOKEN_FILE");
      expect(read).not.toHaveBeenCalled(); expect(profileRead).not.toHaveBeenCalled();
      expect(f.fetcher).not.toHaveBeenCalled(); expect(other.seen).toEqual([]); expect(f.seen).toEqual([]);
    });
    it.each(["env", "flag"])("a complete %s pair selects its distinct origin and ignores partial lower tiers", async (source) => {
      const destination = await fixture(), f = await fixture();
      vi.stubEnv("OMEGA_THREADS_SERVER", source === "env" ? destination.url : f.url);
      vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", source === "env" ? f.envFile : undefined);
      for (const json of [false, true]) expect((await f.run(...argsFor(action), ...(json ? ["--json"] : []),
        ...(source === "flag" ? ["--server", destination.url, "--token-file", f.flagFile] : []))).code).toBe(0);
      expect(f.seen).toEqual([]);
      expect(destination.seen).toEqual(Array.from({ length: 2 }, () => ({ method: "GET",
        url: `/studio/v1/threads${action === "get" ? "/thread-1" : ""}`, authorization: `Bearer ${source === "env" ? envToken : flagToken}` })));
    });
    it("a flag server cannot borrow a complete environment credential pair", async () => {
      const destination = await fixture(), f = await fixture();
      vi.stubEnv("OMEGA_THREADS_SERVER", destination.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.envFile);
      const read = vi.mocked(fs.readFile).mockClear(), profileRead = vi.spyOn(profileTokens, "readProfileTokenFile");
      expect((await f.run(...argsFor(action), "--server", f.url)).code).toBe(2);
      expect(read).not.toHaveBeenCalled(); expect(profileRead).not.toHaveBeenCalled(); expect(f.fetcher).not.toHaveBeenCalled();
    });
    it("names all three sources when the connection is absent", async () => {
      const f = await fixture(); setProfileConnection(process.env, "active", undefined, f.requester);
      const result = await f.run(...argsFor(action)); expect(result.code).toBe(2);
      for (const source of ["--server", "--token-file", "OMEGA_THREADS_SERVER", "OMEGA_THREADS_TOKEN_FILE", "active profile"]) expect(result.stderr).toContain(source);
      expect(f.fetcher).not.toHaveBeenCalled();
    });
  });
  it("honors OMEGA_PROFILE over the active pointer", async () => {
    const f = await fixture(); setActiveProfile(process.env, "other"); vi.stubEnv("OMEGA_PROFILE", "active");
    expect((await f.run("list")).code).toBe(0); expect(f.seen[0]?.authorization).toBe(`Bearer ${profileToken}`);
  });
  it.each(["OMEGA_THREADS_SERVER", "OMEGA_THREADS_TOKEN_FILE"])("does not fall back for empty %s", async (key) => {
    const f = await fixture(); vi.stubEnv(key, ""); expect((await f.run("list")).code).toBe(2); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each(["symlink", "directory", "permissions", "other", "default", "oversize", "missing"])("guards profile token %s", async (kind) => {
    const f = await fixture(); let file = f.tokenFile;
    if (kind === "symlink") { file = join(f.dir, "link"); await symlink(f.tokenFile, file); }
    if (kind === "directory") file = profileHome();
    if (kind === "permissions") await chmod(file, 0o644);
    if (kind === "other" || kind === "default") { file = join(profileHome(process.env, kind), "token"); await writeFile(file, profileToken, { mode: 0o600 }); }
    if (kind === "oversize") await writeFile(file, "x".repeat(4097));
    if (kind === "missing") file = join(f.dir, "absent");
    f.connection(file); const result = await f.run("list");
    expect(result.code).toBe(2); expect(result.stderr).toContain("Profile token");
    expect(result.text).not.toContain(file); expect(result.text).not.toContain(profileToken); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("preserves explicit symlink and 0644 token semantics", async () => {
    const f = await fixture(), link = join(f.dir, "link"); await symlink(f.flagFile, link);
    expect((await f.run("list", "--server", f.url, "--token-file", link)).code).toBe(0); expect(f.seen[0]?.authorization).toBe(`Bearer ${flagToken}`);
  });
  it.each(["", "short", "invalid token with spaces", "x".repeat(20) + "\nother"])("rejects malformed token %#", async (token) => {
    const f = await fixture(); await writeFile(f.tokenFile, token); expect((await f.run("list")).code).toBe(2); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each([
    ["unknown"], ["get"], ["get", "a", "b"], ["list", "extra"], ["list", "--unknown"], ["list", "--json", "--json"],
    ["list", "--server"], ["get", ""],
    ["get", "thread-1", "--limit", "2"], ["list", "--limit"], ["list", "--limit", "0"], ["list", "--limit", "201"],
    ["list", "--limit", "1.5"], ["list", "--limit", "NaN"], ["list", "--limit", "1", "--limit", "2"]
  ])("rejects invalid usage %j before HTTP", async (...args) => {
    const f = await fixture(); expect((await f.run(...args)).code).toBe(2); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each(["http://example.invalid", "https://user:pass@example.invalid", "ftp://localhost", "https://example.invalid?", "https://example.invalid#", "invalid", "https:///user@example.invalid", "https:////@example.invalid", "https:\\@example.invalid", "https://@example.invalid", " https://example.invalid", "https://example.invalid:\t", "https://%65xample.invalid"])("refuses server %s", async (url) => {
    const f = await fixture(); f.fetcher.mockRejectedValue(new Error("network disabled"));
    const read = vi.mocked(fs.readFile).mockClear(), profileRead = vi.spyOn(profileTokens, "readProfileTokenFile");
    expect((await f.run("list", "--server", url, "--token-file", f.flagFile)).code).toBe(2);
    expect(read).not.toHaveBeenCalled(); expect(profileRead).not.toHaveBeenCalled(); expect(f.fetcher).not.toHaveBeenCalled();
  });
  // The same written-authority check as omega runs (runs-remote.ts serverUrl): the parser must not repair the host.
  it.each([
    ["a shortened IPv4 host", "http://127.1"], ["a hex IPv4 host", "http://0x7f.0.0.1"],
    ["an explicit default HTTPS port", "https://example.invalid:443"], ["an explicit default HTTP port", "http://127.0.0.1:80"],
    ["a case-changed non-ASCII host", "https://\u00c9XAMPLE.invalid"]
  ])("refuses a server URL with %s, whose written authority is not the parsed host, before the token read or any request", async (_kind, url) => {
    for (const source of ["flag", "env"] as const) {
      const f = await fixture(); f.fetcher.mockRejectedValue(new Error("network disabled"));
      const read = vi.mocked(fs.readFile).mockClear(), profileRead = vi.spyOn(profileTokens, "readProfileTokenFile");
      if (source === "env") { vi.stubEnv("OMEGA_THREADS_SERVER", url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.envFile); }
      const result = await (source === "flag" ? f.run("list", "--server", url, "--token-file", f.flagFile) : f.run("list"));
      expect(result.code).toBe(2); expect(result.text).toBe("");
      expect(result.stderr).toContain("Invalid thread server URL");
      expect(read).not.toHaveBeenCalled(); expect(profileRead).not.toHaveBeenCalled(); expect(f.fetcher).not.toHaveBeenCalled();
    }
  });
  it("accepts a plain loopback server URL and one that differs only in ASCII case, as omega runs does", async () => {
    const f = await fixture();
    const plain = await f.run("list", "--server", f.url, "--token-file", f.flagFile);
    expect(plain.code).toBe(0); expect(f.seen.length).toBe(1);
    const upper = await f.run("list", "--server", f.url.replace("http://", "HTTP://"), "--token-file", f.flagFile);
    expect(upper.code).toBe(0); expect(f.seen.length).toBe(2);
  });
  it("passes the list limit and emits summary JSON", async () => {
    const f = await fixture(), result = await f.run("list", "--limit", "2", "--json");
    expect(result.code).toBe(0); expect(JSON.parse(result.text)).toEqual({ threads: [summary], total: 1, nextOffset: null });
    expect(f.seen[0]?.url).toBe("/studio/v1/threads?limit=2");
    expect(JSON.parse((await f.run("get", thread.id, "--json")).text)).toEqual(summary);
  });
  it("bounds the human table to 50 rows of at most 320 characters, then says how many of the total it shows", async () => {
    const threads = Array.from({ length: 60 }, (_, index) => ({ ...thread, id: `thread-${index}`, metadata: { ["visible-" + "x".repeat(2000)]: "discarded" } }));
    const f = await fixture({ body: { threads, total: 60, nextOffset: null } }), result = await f.run("list");
    expect(result.code).toBe(0);
    const lines = splitLiteral(result.text.slice(0, -1), "\n"); expect(lines).toHaveLength(1 + 50 + 2);
    expect(lines[0]).toBe(`THREAD     STATUS  CREATED${" ".repeat(15)}METADATA`);
    const rows = lines.slice(1, 51);
    expect(rows.every((line) => line.startsWith("thread-") && line.includes("  idle    2026-11-17T00:00:00Z  visible-") && line.length === 320)).toBe(true);
    expect(rows[49]!.startsWith("thread-49  ")).toBe(true); expect(result.text).not.toContain("thread-50 ");
    expect(lines.slice(51)).toEqual(["10 more threads; use --json.", "Showing 50 of 60 threads · details: omega threads state <threadId>"]);
  });
  it("refuses redirects without contacting the target", async () => {
    const target = await fixture(), f = await fixture({ status: 302, location: target.url, raw: "" });
    expect((await f.run("list")).code).toBe(1); expect(target.seen).toEqual([]); expect(f.seen).toHaveLength(1);
  });
  it.each(["headers", "body"] as const)("30 second timeout aborts observed stalled %s", async (stall) => {
    const f = await fixture({ stall }), controller = new AbortController();
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    let reading = false;
    const original = ReadableStreamDefaultReader.prototype.read;
    vi.spyOn(ReadableStreamDefaultReader.prototype, "read").mockImplementation(function (this: ReadableStreamDefaultReader) {
      reading = true; return original.call(this);
    });
    const pending = f.run("list");
    const watchdog = setTimeout(() => controller.abort(), 3000);
    try {
      await vi.waitFor(() => { expect(f.seen).toHaveLength(1); if (stall === "body") expect(reading).toBe(true); }, { timeout: 2000 });
      controller.abort(); const result = await pending;
      expect(result.code).toBe(1); expect(result.stderr).toContain("timed out"); expect(spy).toHaveBeenCalledWith(30000);
    } finally { clearTimeout(watchdog); controller.abort(); await pending; }
  });
  it.each([{ raw: "invalid JSON" }, { body: null }, { body: { threads: null } },
    { body: { threads: [{}], total: 1, nextOffset: null } }, { status: 201 }, { status: 401, body: { error: { code: "unauthorized", message: "denied" } } }
  ])("rejects invalid or oversized response %#", async (reply) => {
    const f = await fixture(reply); expect((await f.run("list")).code).toBe(1);
  });
  it("never prints reflected tokens or terminal controls in server errors", async () => {
    const f = await fixture({ status: 404, body: { error: { code: profileToken, message: `missing\n\u001b ${profileToken}` } } });
    const result = await f.run("get", thread.id); expect(result.code).toBe(1); expect(result.text).not.toContain(profileToken);
    expect(regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, result.stderr.slice(0, -1))).toBe(false); expect(splitLiteral(result.stderr, "\n")).toHaveLength(2);
  });
  it.todo("INTEGRATION BLOCKER: sibling registers threads list/get in public help; help-public.ts is outside task scope");
  it.todo("INTEGRATION BLOCKER: Bash/Zsh/Fish verb-aware options and top-level Fish scoping; completions-templates.ts is outside task scope");
  it("dispatches threads through the public entrypoint with usage exit status", async () => {
    const f = await fixture();
    const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const run = (args: string[]) => spawnSync(process.execPath, [cli, "threads", ...args], { cwd: f.dir,
      env: { PATH: process.env.PATH, HOME: f.dir, USERPROFILE: f.dir, OMEGA_HOME: join(f.dir, "public-home"), NO_COLOR: "1" },
      encoding: "utf8", timeout: 30000 });
    const help = run(["--help"]); expect(help.status).toBe(0);
    expect(help.stdout).toContain("omega threads list"); expect(help.stdout).toContain("omega threads get");
    const bad = run(["get", "--json"]); expect(bad.status).toBe(2); expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain("invalid_request"); expect(f.seen).toEqual([]);
  }, 65000);
  it.each(actions)("redacts exact literal and mixed-case percent spellings in retained %s keys", async (action) => {
    const token = "synthetic+bearer/0123456789==";
    const encoded = "synthetic%2bbearer%2F0123456789%3d%3D";
    const keys = [`raw-${token}`, `encoded-${encoded}`, "sibling", controls];
    const row = { ...thread, metadata: Object.fromEntries(keys.map((key) => [key, "discarded"])) };
    const f = await fixture({ body: action === "get" ? row : { threads: [row], total: 1, nextOffset: null } });
    await writeFile(f.tokenFile, token);
    const expected = { ...summary, metadataKeys: ["raw-[redacted]", "encoded-[redacted]", "sibling", controls] };
    for (const json of [false, true]) {
      const result = await f.run(...argsFor(action), ...(json ? ["--json"] : []));
      expect(result.code).toBe(0); expect(result.text).not.toContain(token); expect(result.text).not.toContain(encoded);
      // Line by line: the list table spans several lines.
      expect(splitLiteral(result.text.slice(0, -1), "\n").some((line) => regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, line))).toBe(false);
      if (json) expect(JSON.parse(result.text)).toEqual(action === "get" ? expected : { threads: [expected], total: 1, nextOffset: null });
      else if (action === "get") expect(result.text).toContain('"metadataKeys":["raw-[redacted]","encoded-[redacted]","sibling","\\u001b\\u0085\\u2028\\u2029\\u202e\\u2066"]');
      else expect(result.text).toContain("  raw-[redacted], encoded-[redacted], sibling, ");
    }
    expect(f.seen).toEqual(Array.from({ length: 2 }, () => ({ method: "GET", url: `/studio/v1/threads${action === "get" ? "/thread-1" : ""}`, authorization: `Bearer ${token}` })));
  });
  it.each(actions)("never splices a token across generated JSON escapes for %s", async (action) => {
    const token = "u001babcdefghijklmnop", row = { ...thread, metadata: { ["\u001babcdefghijklmnop"]: "discarded" } };
    const f = await fixture({ body: action === "get" ? row : { threads: [row], total: 1, nextOffset: null } });
    await writeFile(f.tokenFile, token);
    const result = await f.run(...argsFor(action), "--json");
    expect(result.text).not.toContain(token);
    if (result.code === 0) expect(() => JSON.parse(result.text)).not.toThrow();
    else { expect(result.code).toBe(1); expect(result.stderr).toContain("Thread output"); }
  });
  it.each(["token", "invalid_request", "RFC"])("invalid candidate %s cannot alter the fixed diagnostic", async (token) => {
    const f = await fixture(); await writeFile(f.tokenFile, token);
    const result = await f.run("list", "--json"); expect(result.code).toBe(2);
    expect(result.stderr).toBe("error: invalid_request: Token file must contain one RFC 6750 bearer token of at least 20 characters.\n");
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each(["../escape", "a/b", "a\n", "a%2Fb", "雪 " + "x".repeat(129), "-opaque"])("accepts opaque ID %j as one encoded path segment", async (id) => {
    const reply: Reply = { body: { ...thread, id } }, f = await fixture(reply);
    for (const target of id === "-opaque" ? [id, "--opaque", "--help"] : [id]) {
      reply.body = { ...thread, id: target };
      const result = await f.run("get", "--json", "--", target); expect(result.code).toBe(0);
      expect(f.seen.at(-1)?.url).toBe(`/studio/v1/threads/${encodeURIComponent(target)}`);
      expect(JSON.parse(result.text).id).toBe(target); expect(result.text).not.toContain("\n\n");
    }
  });
  it.each([".", ".."])("does not normalize dot-only ID %s into another route", async (id) => {
    const f = await fixture({ body: { ...thread, id } });
    const result = await f.run("get", id, "--json");
    // URL clients normalize even percent-encoded dot segments. Refuse rather than request another resource.
    expect(result.code).toBe(2); expect(result.stderr).toContain("cannot be transported"); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each([{ total: 0, nextOffset: null }, { total: 2, nextOffset: null }, { total: 2, nextOffset: 0 },
    { total: 3, nextOffset: 2 }, { total: 1, nextOffset: 1 }, { total: "1", nextOffset: null }, { total: 2, nextOffset: "1" }])("rejects inconsistent pagination %# before trimming", async (pagination) => {
    const f = await fixture({ body: { threads: [thread], ...pagination } });
    const result = await f.run("list", "--limit", "1", "--json"); expect(result.code).toBe(1);
    expect(result.stderr).toBe("error: request_failed: Invalid thread response.\n");
  });
  it("reports server pages separately from the human display cap", async () => {
    const threads = Array.from({ length: 60 }, (_, index) => ({ ...thread, id: `thread-${index}` }));
    const f = await fixture({ body: { threads, total: 61, nextOffset: 60 } });
    const result = await f.run("list"); expect(result.code).toBe(0);
    expect(result.text).toContain("10 more threads; use --json.");
    expect(result.text).toContain("Additional server pages exist; this command reads only the first page.");
  });
  it("bounds get width using a visible retained metadata key", async () => {
    const f = await fixture({ body: { ...thread, metadata: { ["visible-" + "x".repeat(2000)]: "discarded" } } });
    const result = await f.run("get", thread.id); expect(result.code).toBe(0);
    expect(result.text).toContain("visible-"); expect(result.text.slice(0, -1)).toHaveLength(320);
  });
  it.each(actions)("refuses same-origin redirects without following for %s", async (action) => {
    const reply: Reply = { status: 302, raw: "" }, f = await fixture(reply); reply.location = `${f.url}/redirect-target`;
    const result = await f.run(...argsFor(action), "--json"); expect(result.code).toBe(1);
    expect(result.stderr).toBe("error: request_failed: Thread redirects are refused.\n");
    expect(f.seen).toHaveLength(1); expect(f.seen[0]?.url).not.toContain("redirect-target");
  });
  it.each([301, 302, 303, 307, 308, 304, 201, 401, 403])("rejects HTTP %s before parsing a success-shaped body and cancels it", async (status) => {
    const f = await fixture(), cancel = vi.fn(async () => {});
    f.fetcher.mockResolvedValue({ status, body: { cancel } } as unknown as Response);
    const result = await f.run("list", "--json"); expect(result.code).toBe(1); expect(cancel).toHaveBeenCalledOnce();
    expect(result.stderr).toBe(`error: request_failed: ${[301, 302, 303, 307, 308].includes(status) ? "Thread redirects are refused." : `Thread server returned HTTP ${status}.`}\n`);
  });
  it.each(actions)("rejects 403 with a valid %s success body specifically by HTTP status", async (action) => {
    const f = await fixture({ status: 403 }); const result = await f.run(...argsFor(action), "--json");
    expect(result.code).toBe(1); expect(result.stderr).toBe("error: request_failed: Thread server returned HTTP 403.\n");
  });
  it.each(actions)("enforces exact multibyte response byte boundary for %s", async (action) => {
    const reply: Reply = {}, f = await fixture(reply);
    const shape = (padding: string) => JSON.stringify(action === "get" ? { ...thread, name: padding }
      : { threads: [{ ...thread, name: padding }], total: 1, nextOffset: null });
    const remaining = 1048576 - Buffer.byteLength(shape(""));
    const padding = "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2);
    reply.raw = shape(padding); expect(Buffer.byteLength(reply.raw)).toBe(1048576);
    expect((await f.run(...argsFor(action), "--json")).code).toBe(0);
    reply.raw = shape(padding + "x"); expect(Buffer.byteLength(reply.raw)).toBe(1048577);
    const oversized = await f.run(...argsFor(action), "--json"); expect(oversized.code).toBe(1);
    expect(oversized.stderr).toBe("error: request_failed: Server response exceeds 1 MiB.\n");
  });
  it.each(actions)("bounds escaped JSON output independently for %s", async (action) => {
    const reply: Reply = {}, f = await fixture(reply);
    for (const length of [170000, 180000]) {
      const row = { ...thread, metadata: { ["\u0085".repeat(length)]: "discarded" } };
      reply.raw = JSON.stringify(action === "get" ? row : { threads: [row], total: 1, nextOffset: null });
      expect(Buffer.byteLength(reply.raw)).toBeLessThan(1048576);
      const result = await f.run(...argsFor(action), "--json");
      if (length === 170000) { expect(result.code).toBe(0); expect(() => JSON.parse(result.text)).not.toThrow(); }
      else { expect(result.code).toBe(1); expect(result.stderr).toBe("error: request_failed: Thread output exceeds 1 MiB.\n"); }
    }
  });
  it("redacts a numeric-looking bearer in a retained string", async () => {
    const token = "100000000000000000000", f = await fixture({ body: { ...thread, metadata: { [token]: "discarded", sibling: Number(token) } } });
    await writeFile(f.tokenFile, token); const result = await f.run("get", thread.id, "--json");
    expect(result.code).toBe(0); expect(result.text).not.toContain(token); expect(JSON.parse(result.text).metadataKeys).toEqual(["[redacted]", "sibling"]); expect(JSON.parse(result.text)).not.toHaveProperty("metadata");
  });
});

describe("omega threads count", () => {
  it("sends one GET with limit=1 and prints the server's total", async () => {
    const f = await fixture({ body: { threads: [thread], total: 7, nextOffset: 1 } });
    const human = await f.run("count");
    expect(human).toMatchObject({ code: 0, text: "7\n" });
    const json = await f.run("count", "--json");
    expect(json.code).toBe(0); expect(JSON.parse(json.text)).toEqual({ count: 7 });
    expect(f.seen).toEqual(Array.from({ length: 2 }, () => ({ method: "GET", url: "/studio/v1/threads?limit=1", authorization: `Bearer ${profileToken}` })));
  });
  it("counts an empty server as zero", async () => {
    const f = await fixture({ body: { threads: [], total: 0, nextOffset: null } });
    expect(await f.run("count")).toMatchObject({ code: 0, text: "0\n" });
  });
  it.each([-1, 1.5, "3", null, 2 ** 53, undefined])("refuses total %j with exit 1 and invalid response", async (total) => {
    const f = await fixture({ body: { threads: [], ...(total === undefined ? {} : { total }), nextOffset: null } });
    const result = await f.run("count");
    expect(result.code).toBe(1); expect(result.text).toBe("");
    expect(result.stderr.toLowerCase()).toContain("invalid response");
    expect(f.seen.length).toBe(1);
  });
  it("refuses a non-object response with exit 1", async () => {
    const f = await fixture({ body: [1] });
    const result = await f.run("count", "--json");
    expect(result.code).toBe(1); expect(result.stderr.toLowerCase()).toContain("invalid response");
    expect(f.seen.length).toBe(1);
  });
  it.each([["--limit", "5"], ["thread-1"], ["--offset", "1"]])("refuses count %s with exit 2 before any request", async (...args) => {
    const f = await fixture();
    const result = await f.run("count", ...args);
    expect(result.code).toBe(2); expect(result.stderr).toContain("invalid_request");
    expect(result.stderr).not.toContain("Unknown threads action");
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each(["env", "flag"])("counts over the %s connection pair", async (source) => {
    const f = await fixture({ body: { threads: [], total: 3, nextOffset: null } });
    const flags = source === "flag" ? ["--server", f.url, "--token-file", f.flagFile] : [];
    if (source === "env") { vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.envFile); }
    expect(await f.run("count", ...flags)).toMatchObject({ code: 0, text: "3\n" });
    expect(f.seen[0]?.authorization).toBe(`Bearer ${source === "flag" ? flagToken : envToken}`);
  });
  it("refuses a count with a lone flag server before any read or request", async () => {
    const f = await fixture();
    const read = vi.mocked(fs.readFile).mockClear();
    const result = await f.run("count", "--server", f.url);
    expect(result.code).toBe(2); expect(result.stderr).toContain("matched pairs");
    expect(read).not.toHaveBeenCalled(); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("shows the count verb in help", async () => {
    const f = await fixture();
    const result = await f.run("--help");
    expect(result.text).toContain("omega threads count [--json] [--server <url>] [--token-file <path>]");
  });
});

describe("omega threads: an unreadable flag or environment token file is a usage error", () => {
  const kinds = ["missing", "directory", "not a directory"] as const;
  const cases = (["list", "get", "count"] as const).flatMap((action) => (["flag", "environment"] as const).flatMap((source) => kinds.map((kind) => [action, source, kind] as const)));
  it.each(cases)("%s with a %s token file that is %s exits 2 naming its source, never the path, with no request", async (action, source, kind) => {
    const f = await fixture();
    const file = kind === "missing" ? join(f.dir, "absent-token") : kind === "directory" ? f.dir : join(f.flagFile, "child");
    const args = action === "get" ? ["get", thread.id] : [action];
    if (source === "flag") args.push("--server", f.url, "--token-file", file);
    else { vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", file); }
    const result = await f.run(...args);
    expect(result.code).toBe(2);
    expect(result.text).toBe("");
    expect(result.stderr).toBe(`error: invalid_request: Cannot read the token file named by ${source === "flag" ? "--token-file" : "OMEGA_THREADS_TOKEN_FILE"}.\n`);
    expect(result.stderr.includes(f.dir)).toBe(false);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });
  it("keeps any other token-file read error a request failure, exit 1", async () => {
    const f = await fixture();
    vi.mocked(fs.readFile).mockImplementationOnce(async () => { throw Object.assign(new Error("i/o error"), { code: "EIO" }); });
    const result = await f.run("list", "--server", f.url, "--token-file", f.flagFile);
    expect(result.code).toBe(1);
    expect(result.text).toBe("");
    expect(result.stderr).toBe("error: request_failed: Thread request, response, filesystem or output operation failed.\n");
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("omega threads list: the walk 2 table (T1)", () => {
  /** A value as one shell word: bare when it holds only plain characters, else single-quoted (as threads admin prints it). */
  const word = (value: string) => regExpTest(/^[A-Za-z0-9_\/.:@%+=,~-]+(?![\s\S])/, value) ? value : `'${regExpReplace(value, /'/g, "'\\''")}'`;
  const ENV_PAIR = "(uses OMEGA_THREADS_SERVER / OMEGA_THREADS_TOKEN_FILE)";
  const rows = [
    { ...thread, id: "thread_91947f32", createdAt: "2026-11-22T05:35:51.977Z", updatedAt: "2026-11-22T05:35:51.977Z" },
    { ...thread, id: "thread_690962b8", metadata: { purpose: "walk", step: 2 }, createdAt: "2026-11-22T05:35:49.856Z", updatedAt: "2026-11-22T05:35:49.856Z" }
  ];
  const useEnvironmentPair = (f: { url: string; envFile: string }) => { vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.envFile); };

  it("list without --json prints a THREAD, STATUS, CREATED, METADATA table, a count line and a details hint with the flags the user passed", async () => {
    const f = await fixture({ body: { threads: rows, total: 2, nextOffset: null } });
    const result = await f.run("list", "--server", f.url, "--token-file", f.flagFile);
    expect(result).toEqual({ code: 0, stderr: "", text: [
      `THREAD${" ".repeat(11)}STATUS  CREATED${" ".repeat(15)}METADATA`,
      "thread_91947f32  idle    2026-11-22T05:35:51Z  -",
      "thread_690962b8  idle    2026-11-22T05:35:49Z  purpose, step",
      `2 threads · details: omega threads state <threadId> --server ${word(f.url)} --token-file ${word(f.flagFile)}`,
      ""
    ].join("\n") });
  });

  it("list's details hint names the OMEGA_THREADS pair for an environment connection and is bare for a profile", async () => {
    const f = await fixture();
    const profile = await f.run("list");
    useEnvironmentPair(f);
    const environment = await f.run("list");
    expect([profile.code, environment.code]).toEqual([0, 0]);
    expect(profile.text).toBe(`THREAD    STATUS  CREATED${" ".repeat(15)}METADATA\nthread-1  idle    2026-11-17T00:00:00Z  -\n1 thread · details: omega threads state <threadId>\n`);
    expect(environment.text.endsWith(`\n1 thread · details: omega threads state <threadId> ${ENV_PAIR}\n`)).toBe(true);
  });

  it("an empty list says No threads on <server> and how to create one over the connection the user passed", async () => {
    const f = await fixture({ body: { threads: [], total: 0, nextOffset: null } });
    const flags = await f.run("list", "--server", f.url, "--token-file", f.flagFile);
    const profile = await f.run("list");
    useEnvironmentPair(f);
    const environment = await f.run("list");
    expect(flags).toEqual({ code: 0, stderr: "",
      text: `No threads on ${f.url}.\nCreate one with: omega threads create --server ${word(f.url)} --token-file ${word(f.flagFile)}\n` });
    // A write never uses a profile, so the hint asks for the token file a write needs.
    expect(profile).toEqual({ code: 0, stderr: "", text: `No threads on ${f.url}.\nCreate one with: omega threads create --server ${word(f.url)} --token-file <path>\n` });
    expect(environment).toEqual({ code: 0, stderr: "", text: `No threads on ${f.url}.\nCreate one with: omega threads create ${ENV_PAIR}\n` });
  });

  it("the list table shows redacted metadata key names and no terminal controls", async () => {
    const f = await fixture({ reflect: true });
    const result = await f.run("list", "--server", f.url, "--token-file", f.flagFile);
    expect(result.code).toBe(0);
    expect(result.text).not.toContain(flagToken);
    expect(splitLiteral(result.text.slice(0, -1), "\n").some((line) => regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, line))).toBe(false);
    expect(result.text).toContain("thread-1  idle    2026-11-17T00:00:00Z  [redacted], sibling, ");
  });

  it("a list cut by the server's paging or --limit says how many of the server's total it shows", async () => {
    const paged = await fixture({ body: { threads: [thread, { ...thread, id: "thread-2" }], total: 5, nextOffset: 2 } });
    const pagedLines = splitLiteral((await paged.run("list")).text.slice(0, -1), "\n");
    expect(pagedLines.slice(-2)).toEqual(["Additional server pages exist; this command reads only the first page.",
      "Showing 2 of 5 threads · details: omega threads state <threadId>"]);
    const limited = await fixture({ body: { threads: [thread, { ...thread, id: "thread-2" }], total: 2, nextOffset: null } });
    const limitedText = (await limited.run("list", "--limit", "1")).text;
    expect(limitedText).toBe(`THREAD    STATUS  CREATED${" ".repeat(15)}METADATA\nthread-1  idle    2026-11-17T00:00:00Z  -\nShowing 1 of 2 threads · details: omega threads state <threadId>\n`);
  });

  it("an interrupted thread widens the STATUS column for every row", async () => {
    const f = await fixture({ body: { threads: [thread, { ...thread, id: "thread-2", status: "interrupted" }], total: 2, nextOffset: null } });
    const lines = splitLiteral((await f.run("list")).text, "\n");
    expect(lines.slice(0, 3)).toEqual([`THREAD    STATUS       CREATED${" ".repeat(15)}METADATA`,
      "thread-1  idle         2026-11-17T00:00:00Z  -", "thread-2  interrupted  2026-11-17T00:00:00Z  -"]);
  });

  it("list --json stays byte-for-byte the script form", async () => {
    const f = await fixture();
    expect(await f.run("list", "--json")).toEqual({ code: 0, stderr: "",
      text: '{"threads":[{"id":"thread-1","status":"idle","createdAt":"2026-11-17T00:00:00Z","updatedAt":"2026-11-17T00:00:00Z","metadataKeys":[]}],"total":1,"nextOffset":null}\n' });
  });
});
