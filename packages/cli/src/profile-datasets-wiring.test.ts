import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { datasetsCommand } from "./datasets-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import * as profileTokenReader from "./profile-token-file.js";
import { ownField, regExpTest } from "./own-fields.js";

const dirs: string[] = [], servers: Server[] = [];
const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
const actions = ["list", "get", "export", "delete"] as const;
type Action = typeof actions[number];
const missingConnection = "Set --server and --token-file, or OMEGA_DATASETS_SERVER and OMEGA_DATASETS_TOKEN_FILE.";
afterEach(async () => {
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function endpoint() {
  const seen: { method: string; url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const method = Object.hasOwn(req, "method") ? ownField(req, "method") ?? "" : "";
    const url = Object.hasOwn(req, "url") ? ownField(req, "url") ?? "" : "";
    const authorization = Object.hasOwn(req.headers, "authorization") ? ownField(req.headers, "authorization") : undefined;
    seen.push({ method, url, authorization });
    const token = authorization?.slice("Bearer ".length) ?? "", protocol = "studio-datasets/1";
    const row = { id: "row-1", input: { [token]: token }, output: token, source: null, createdAt: null };
    const body = method === "DELETE" ? { protocol, dataset: profileToken, rows: 1 }
      : url.endsWith("/datasets") ? { protocol, location: token, datasets: [{ name: token, rows: 1, updatedAt: null, entries: [token] }] }
      : { protocol, name: profileToken, location: token, rows: [row] };
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body));
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
async function fixture() {
  const root = resolve("../../.omega/profile-datasets-wiring/fixtures"); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_DATASETS_SERVER", undefined); vi.stubEnv("OMEGA_DATASETS_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); createProfile({ name: "other" }); setActiveProfile(process.env, "active");
  const requester = captureProfileRequester(), local = await endpoint(), other = await endpoint();
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, ` ${profileToken}\n`, { mode: 0o600 }); await chmod(tokenFile, 0o600);
  await writeFile(envFile, envToken, { mode: 0o644 }); await chmod(envFile, 0o644);
  await writeFile(flagFile, flagToken, { mode: 0o644 }); await chmod(flagFile, 0o644);
  const connection = (token = tokenFile, server = local.url) => setProfileConnection(process.env, "active", { studioServer: server, tokenFile: token }, requester);
  connection();
  setProfileConnection(process.env, "other", { studioServer: other.url, tokenFile: join(dir, "absent") }, { name: "default", role: "operator" });
  const out = join(dir, "rows.jsonl");
  const run = async (...args: string[]) => {
    let text = "";
    const code = await datasetsCommand(args, { stdout: (chunk) => { text += chunk; } });
    return { code, text };
  };
  const actionArgs = (action: Action): string[] => action === "list" ? [action] : [action, profileToken,
    ...(action === "export" ? ["--out", out] : action === "delete" ? ["--yes"] : [])];
  const fetcher = vi.spyOn(globalThis, "fetch");
  return { dir, out, local, other, tokenFile, envFile, flagFile, connection, run, actionArgs, requester, fetcher };
}
function safeRefusal(result: { code: number; text: string }, path: string, sentence: string) {
  expect(result).toEqual({ code: 2, text: `error: invalid_request: ${sentence}\n` });
  expect(result.text).not.toContain(path); expect(result.text).not.toContain(profileToken);
  expect(regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, result.text.trimEnd())).toBe(false);
}
function noRequests(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.fetcher).not.toHaveBeenCalled(); expect(f.local.seen).toEqual([]); expect(f.other.seen).toEqual([]);
}

it("reads only the Studio tokenFile and never substitutes a controlPlaneTokenFile", async () => {
  const f = await fixture(), read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
  await chmod(f.flagFile, 0o600);
  const management = { studioServer: f.local.url, controlPlane: f.other.url, controlPlaneTokenFile: f.flagFile };
  setProfileConnection(process.env, "active", { ...management, tokenFile: f.tokenFile }, f.requester);
  expect((await f.run("list")).code).toBe(0);
  expect(read.mock.calls.map(([file]) => file)).toEqual([f.tokenFile]);
  expect(f.local.seen).toHaveLength(1);
  expect(f.local.seen[0]).toMatchObject({ method: "GET", url: "/studio/v1/datasets", authorization: `Bearer ${profileToken}` });

  setProfileConnection(process.env, "active", management, f.requester);
  read.mockClear();
  expect((await f.run("list")).code).toBe(2);
  expect(read).not.toHaveBeenCalled();
  expect(f.local.seen).toHaveLength(1);
  expect(f.other.seen).toEqual([]);
});

describe("datasets active-profile connection resolution", () => {
  it.each(actions)("%s uses only the active connection and redacts the profile token", async (action) => {
    const f = await fixture(), result = await f.run(...f.actionArgs(action));
    expect(result.code).toBe(0); expect(result.text).not.toContain(profileToken);
    expect(f.local.seen).toEqual([{ method: action === "delete" ? "DELETE" : "GET",
      url: `/studio/v1/datasets${action === "list" ? "" : `/${profileToken}`}`, authorization: `Bearer ${profileToken}` }]);
    expect(f.other.seen).toEqual([]);
    if (action === "export") {
      const text = await readFile(f.out, "utf8"); expect(text).not.toContain(profileToken);
      expect(JSON.parse(text)).toEqual({ id: "row-1", input: { "[redacted]": "[redacted]" }, output: "[redacted]", source: null, createdAt: null });
    } else expect(result.text).toContain("[redacted]");
  });
  it.each(["list", "get"] as const)("%s --json redacts decoded keys and values", async (action) => {
    const f = await fixture(), result = await f.run(...f.actionArgs(action), "--json");
    expect(result.code).toBe(0); expect(result.text).not.toContain(profileToken); expect(result.text).toContain("[redacted]");
    expect(JSON.parse(result.text)).toMatchObject({ protocol: "studio-datasets/1", location: "[redacted]" });
  });
  it.each(actions)("%s redacts the profile token reflected in errors", async (action) => {
    const f = await fixture();
    f.fetcher.mockResolvedValue(new Response(JSON.stringify({ error: { code: "dataset_not_found", message: `missing\n\u001b ${profileToken}` } }), { status: 404 }));
    const result = await f.run(...f.actionArgs(action));
    expect(result).toEqual({ code: 1, text: "error: dataset_not_found (HTTP 404)\n" }); expect(result.text).not.toContain(profileToken);
    expect(regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, result.text.trimEnd())).toBe(false);
  });
  it("OMEGA_PROFILE overrides the persisted active pointer", async () => {
    const f = await fixture(); setActiveProfile(process.env, "other"); vi.stubEnv("OMEGA_PROFILE", "active");
    expect((await f.run("list")).code).toBe(0); expect(f.local.seen).toHaveLength(1); expect(f.other.seen).toEqual([]);
  });
  describe.each(actions)("%s precedence and refusal", (action) => {
    it.each(["env", "flag"])("refuses a %s server alone even when equal to the profile server", async (source) => {
      const f = await fixture(), flags: string[] = [];
      if (source === "env") vi.stubEnv("OMEGA_DATASETS_SERVER", f.local.url); else flags.push("--server", f.local.url);
      safeRefusal(await f.run(...f.actionArgs(action), ...flags), f.tokenFile, source === "flag" ? "--server needs --token-file. Environment and profile tokens cannot be used with a flag server." : "OMEGA_DATASETS_SERVER needs OMEGA_DATASETS_TOKEN_FILE. A profile token cannot be used with an environment server."); noRequests(f);
    });
    const precedence = [
      ["env token only", "profile", "env", envToken], ["both env", "env", "env", envToken],
      ["flag token only", "profile", "flag", flagToken], ["both flags", "flag", "flag", flagToken],
      ["flag server with env token", "flag", "env", envToken], ["env server with flag token", "env", "flag", flagToken]
    ] as const;
    it.each(precedence)("binds both fields to the same source: %s", async (_label, serverSource, tokenSource, token) => {
      const f = await fixture(), flags: string[] = [];
      if (serverSource !== "profile") vi.stubEnv("OMEGA_DATASETS_SERVER", serverSource === "flag" ? f.other.url : `${f.local.url}/env`);
      if (serverSource === "flag") flags.push("--server", `${f.local.url}/flag`);
      vi.stubEnv("OMEGA_DATASETS_TOKEN_FILE", f.envFile);
      if (tokenSource === "flag") flags.push("--token-file", f.flagFile);
      if (serverSource !== tokenSource) {
        f.fetcher.mockRejectedValue(new Error("Unexpected request"));
        const result = await f.run(...f.actionArgs(action), ...flags);
        expect(result.code).toBe(2); expect(result.text).not.toContain(token); noRequests(f); return;
      }
      const result = await f.run(...f.actionArgs(action), ...flags);
      expect(result.code).toBe(0); expect(result.text).not.toContain(token);
      const prefix = `/${serverSource}`;
      expect(f.local.seen).toEqual([{ method: action === "delete" ? "DELETE" : "GET",
        url: `${prefix}/studio/v1/datasets${action === "list" ? "" : `/${profileToken}`}`, authorization: `Bearer ${token}` }]);
      expect(f.other.seen).toEqual([]);
      if (action === "export") expect(await readFile(f.out, "utf8")).not.toContain(token);
    });
    it("retains the existing refusal without a profile connection", async () => {
      const f = await fixture(); setProfileConnection(process.env, "active", undefined, f.requester);
      safeRefusal(await f.run(...f.actionArgs(action)), f.tokenFile, missingConnection); noRequests(f);
    });
    it.each(["symlink", "directory", "permissions", "other", "default", "oversize", "missing"])("refuses unsafe profile token (%s) before any request", async (kind) => {
      const f = await fixture(); let file = f.tokenFile, sentence = "";
      if (kind === "symlink") { file = join(f.dir, "link"); await symlink(f.tokenFile, file); sentence = "Profile token rule: symlinks are not allowed."; }
      if (kind === "directory") { file = profileHome(); sentence = "Profile token rule: a regular file is required."; }
      if (kind === "permissions") { await chmod(file, 0o644); sentence = "Profile token permission rule: group and other permission bits must be clear."; }
      if (kind === "other" || kind === "default") {
        file = join(profileHome(process.env, kind), "token"); await writeFile(file, profileToken, { mode: 0o600 });
        sentence = "Profile token namespace rule: a token inside another profile home is not allowed.";
      }
      if (kind === "oversize") { await writeFile(file, "x".repeat(4097)); sentence = "Profile token size rule: the file must not exceed 4 KiB."; }
      if (kind === "missing") { file = join(f.dir, "missing"); sentence = "Profile token read rule: the file could not be safely read."; }
      f.connection(file); safeRefusal(await f.run(...f.actionArgs(action)), file, sentence); noRequests(f);
    });
  });
  it.each(["env", "flag"])("preserves explicit %s symlink and 0644 token semantics even at the profile path", async (source) => {
    const f = await fixture(), link = join(f.dir, "link"); await symlink(f.flagFile, link); f.connection(link);
    if (source === "env") { vi.stubEnv("OMEGA_DATASETS_SERVER", f.local.url); vi.stubEnv("OMEGA_DATASETS_TOKEN_FILE", link); }
    expect((await f.run("list", ...(source === "flag" ? ["--server", f.local.url, "--token-file", link] : []))).code).toBe(0);
    expect(f.local.seen[0]?.authorization).toBe(`Bearer ${flagToken}`);
  });
  it.each(["env", "flag"])("preserves missing explicit %s token filesystem errors without profile fallback", async (source) => {
    const f = await fixture(), missing = join(f.dir, "absent");
    if (source === "env") { vi.stubEnv("OMEGA_DATASETS_SERVER", f.local.url); vi.stubEnv("OMEGA_DATASETS_TOKEN_FILE", missing); }
    expect(await f.run("list", ...(source === "flag" ? ["--server", f.local.url, "--token-file", missing] : [])))
      .toEqual({ code: 1, text: "error: request_failed: Dataset filesystem or output operation failed.\n" });
    noRequests(f);
  });
  it("explicit connection works with an unknown active profile", async () => {
    const f = await fixture(); vi.stubEnv("OMEGA_PROFILE", "unknown");
    expect((await f.run("list", "--server", f.local.url, "--token-file", f.flagFile)).code).toBe(0);
    expect(f.local.seen[0]?.authorization).toBe(`Bearer ${flagToken}`);
  });
  it.each(["OMEGA_DATASETS_SERVER", "OMEGA_DATASETS_TOKEN_FILE"])("does not replace explicitly empty %s with profile metadata", async (key) => {
    const f = await fixture(); vi.stubEnv(key, "");
    safeRefusal(await f.run("list"), f.tokenFile, missingConnection); noRequests(f);
  });
  it("still validates bearer grammar after a safe profile read", async () => {
    const f = await fixture(); await writeFile(f.tokenFile, "invalid token with spaces");
    safeRefusal(await f.run("list"), f.tokenFile, "Token file must contain one RFC 6750 bearer token of at least 20 characters."); noRequests(f);
  });
  it("documents profile fallback and the explicit server token boundary", async () => {
    const f = await fixture(), result = await f.run("--help");
    expect(result.code).toBe(0); expect(result.text).toContain("active profile");
    expect(result.text).toContain("profile token"); expect(result.text).toContain("profile server"); noRequests(f);
  });
});
