import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimentCommand, type ExperimentCommandIo } from "./experiment-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import * as profileTokenReader from "./profile-token-file.js";
import { ownField, regExpTest } from "./own-fields.js";

const dirs: string[] = [], servers: Server[] = [];
const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
const missingConnection = "experiment: Set --server and --token-file, or OMEGA_EXPERIMENTS_SERVER and OMEGA_EXPERIMENTS_TOKEN_FILE.\n";
const actions = [
  { action: "list", args: ["list"], path: "/studio/v1/experiments" },
  { action: "get", args: ["get", "candidate"], path: "/studio/v1/experiments/candidate" },
  { action: "compare", args: ["compare", "candidate", "--baseline", "baseline"], path: "/studio/v1/experiments/candidate/compare?baseline=baseline" },
] as const;
type ReplyMode = "ok" | "http-error" | "invalid-json" | "invalid-shape";
// Full wire shapes from studio-protocol's experiment.ts and experiment-compare.ts.
// CLI has no direct studio-protocol dependency; keep these deterministic JSON fixtures local.
function replies(token: string) {
  const summary = { protocol: "studio-experiments/1", id: "candidate", name: `echo ${token}`, dataset: "examples", entryId: "check",
    preset: null, status: "completed", total: 1, done: 1, scored: 1, passed: 1, score: 1,
    createdAt: "2026-11-17T00:00:00Z", updatedAt: "2026-11-17T00:00:00Z", endedAt: "2026-11-17T00:00:00Z", problem: null } as const;
  const detail = { ...summary, evaluators: [], results: [{ index: 0, rowId: "case-1", status: "scored", runId: "run-1",
    runStatus: "succeeded", score: 1, passed: true, judges: [], error: null }] } as const;
  const comparison = { protocol: "studio-experiments/1", baselineId: "baseline", candidateId: "candidate", entryId: "check", dataset: "examples",
    baselinePreset: null, candidatePreset: null, status: "improved", verdict: "better", summary: `echo ${token}`,
    improvements: 1, regressions: 0, criticalRegressions: 0, changes: [], generatedAt: summary.createdAt,
    rows: [{ rowId: "case-1", baseline: { runId: "before", score: 0, passed: false },
      candidate: { runId: "after", score: 1, passed: true }, direction: "improved" }] } as const;
  return { list: { protocol: summary.protocol, experiments: [summary] }, get: detail, compare: comparison };
}
afterEach(async () => {
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function endpoint(mode: ReplyMode = "ok") {
  const seen: { method: string; url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const url = Object.hasOwn(req, "url") ? ownField(req, "url") ?? "" : "";
    const authorization = Object.hasOwn(req.headers, "authorization") ? ownField(req.headers, "authorization") : undefined;
    seen.push({ method: Object.hasOwn(req, "method") ? ownField(req, "method") ?? "" : "", url, authorization });
    const token = authorization?.slice(7) ?? "", bodies = replies(token);
    res.writeHead(mode === "http-error" ? 401 : 200, { "content-type": "application/json" });
    res.end(mode === "invalid-json" ? `not-json ${token}` : mode !== "ok" ? JSON.stringify({ error: token })
      : JSON.stringify(url.includes("/compare?") ? bodies.compare : url.endsWith("/candidate") ? bodies.get : bodies.list));
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
async function fixture(mode: ReplyMode = "ok") {
  const root = resolve("../../.omega/profile-experiment-wiring/fixtures"); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_EXPERIMENTS_SERVER", undefined); vi.stubEnv("OMEGA_EXPERIMENTS_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); createProfile({ name: "other" }); setActiveProfile(process.env, "active");
  const requester = captureProfileRequester(), local = await endpoint(mode), other = await endpoint();
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, ` ${profileToken}\n`, { mode: 0o600 });
  await writeFile(envFile, envToken, { mode: 0o644 }); await chmod(envFile, 0o644);
  await writeFile(flagFile, flagToken, { mode: 0o644 }); await chmod(flagFile, 0o644);
  const connection = (file = tokenFile) => setProfileConnection(process.env, "active", { studioServer: local.url, tokenFile: file }, requester);
  connection();
  setProfileConnection(process.env, "other", { studioServer: other.url, tokenFile: join(dir, "absent") }, { name: "default", role: "operator" });
  const run = async (...args: string[]) => {
    let text = "", error = "";
    const io: ExperimentCommandIo = {
      stdout: { write: (chunk: string | Uint8Array) => { text += String(chunk); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { error += String(chunk); return true; } },
    };
    const code = await experimentCommand(args, io);
    return { code, text, error };
  };
  return { dir, local, other, tokenFile, envFile, flagFile, connection, requester, run };
}
function noSecrets(result: { text: string; error: string }) {
  for (const token of [profileToken, envToken, flagToken]) expect(result.text + result.error).not.toContain(token);
}
function noRequests(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.local.seen).toEqual([]); expect(f.other.seen).toEqual([]);
}

it("reads only the Studio tokenFile and never substitutes a controlPlaneTokenFile", async () => {
  const f = await fixture(), read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
  await chmod(f.flagFile, 0o600);
  const management = { studioServer: f.local.url, controlPlane: f.other.url, controlPlaneTokenFile: f.flagFile };
  setProfileConnection(process.env, "active", { ...management, tokenFile: f.tokenFile }, f.requester);
  expect((await f.run("list")).code).toBe(0);
  expect(read.mock.calls.map(([file]) => file)).toEqual([f.tokenFile]);
  expect(f.local.seen).toHaveLength(1);
  expect(f.local.seen[0]).toMatchObject({ method: "GET", url: "/studio/v1/experiments", authorization: `Bearer ${profileToken}` });

  setProfileConnection(process.env, "active", management, f.requester);
  read.mockClear();
  expect((await f.run("list")).code).toBe(2);
  expect(read).not.toHaveBeenCalled();
  expect(f.local.seen).toHaveLength(1);
  expect(f.other.seen).toEqual([]);
});

describe.each(actions)("experiment $action active-profile connection", ({ args, path }) => {
  it.each([false, true])("uses only the active connection and redacts reflected tokens (json=%s)", async (json) => {
    const f = await fixture(), result = await f.run(...args, ...(json ? ["--json"] : []));
    expect(result.code).toBe(0); expect(result.error).toBe(""); noSecrets(result);
    expect(result.text).toContain("echo [redacted]");
    if (json) expect(JSON.parse(result.text)).toEqual(args[0] === "list" ? replies("[redacted]").list
      : args[0] === "get" ? replies("[redacted]").get : replies("[redacted]").compare);
    expect(f.local.seen).toEqual([{ method: "GET", url: path, authorization: `Bearer ${profileToken}` }]);
    expect(f.other.seen).toEqual([]);
  });
  it("honors OMEGA_PROFILE over the persisted active pointer", async () => {
    const f = await fixture(); setActiveProfile(process.env, "other"); vi.stubEnv("OMEGA_PROFILE", "active");
    expect((await f.run(...args)).code).toBe(0); expect(f.local.seen).toHaveLength(1); expect(f.other.seen).toEqual([]);
  });
  it.each(["env", "flag"] as const)("refuses a %s server alone without borrowing the profile token", async (source) => {
    const f = await fixture(), flags: string[] = [];
    // Even the same URL is explicit, not a profile-selected server.
    if (source === "env") vi.stubEnv("OMEGA_EXPERIMENTS_SERVER", f.local.url); else flags.push("--server", f.local.url);
    const result = await f.run(...args, ...flags);
    expect(result).toEqual({ code: 2, text: "", error: source === "flag" ? "experiment: --server needs --token-file. Environment and profile tokens cannot be used with a flag server.\n" : "experiment: OMEGA_EXPERIMENTS_SERVER needs OMEGA_EXPERIMENTS_TOKEN_FILE. A profile token cannot be used with an environment server.\n" }); noSecrets(result); noRequests(f);
  });
  const precedence = [
    ["env token only", "profile", "env", envToken], ["both env", "env", "env", envToken],
    ["flag token only", "profile", "flag", flagToken], ["both flags", "flag", "flag", flagToken],
    ["flag server with env token", "flag", "env", envToken], ["env server with flag token", "env", "flag", flagToken],
  ] as const;
  it.each(precedence)("binds both fields to the same source: %s", async (_label, serverSource, tokenSource, token) => {
    const f = await fixture(), flags: string[] = [];
    if (serverSource !== "profile") vi.stubEnv("OMEGA_EXPERIMENTS_SERVER", serverSource === "flag" ? f.other.url : `${f.local.url}/env`);
    if (serverSource === "flag") flags.push("--server", `${f.local.url}/flag`);
    vi.stubEnv("OMEGA_EXPERIMENTS_TOKEN_FILE", f.envFile);
    if (tokenSource === "flag") flags.push("--token-file", f.flagFile);
    if (serverSource !== tokenSource) {
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
      const result = await f.run(...args, ...flags);
      expect(result.code).toBe(2); noSecrets(result); expect(fetch).not.toHaveBeenCalled(); noRequests(f); return;
    }
    const result = await f.run(...args, ...flags);
    expect(result.code).toBe(0); expect(result.error).toBe(""); noSecrets(result);
    expect(f.local.seen).toEqual([{ method: "GET", url: `/${serverSource}${path}`, authorization: `Bearer ${token}` }]);
    expect(f.other.seen).toEqual([]);
  });
  it.each(["flag", "env"] as const)("preserves explicit %s symlink/0644 token reads even at the profile path", async (source) => {
    const f = await fixture(), link = join(f.dir, "link"); await symlink(f.flagFile, link); f.connection(link);
    if (source === "env") { vi.stubEnv("OMEGA_EXPERIMENTS_SERVER", f.local.url); vi.stubEnv("OMEGA_EXPERIMENTS_TOKEN_FILE", link); }
    const result = await f.run(...args, ...(source === "flag" ? ["--server", f.local.url, "--token-file", link] : []));
    expect(result.code).toBe(0); noSecrets(result); expect(f.local.seen[0]?.authorization).toBe(`Bearer ${flagToken}`);
  });
  it.each(["flag", "env"] as const)("explicit %s pairs ignore unknown profiles", async (source) => {
    const f = await fixture(); vi.stubEnv("OMEGA_PROFILE", "unknown");
    if (source === "env") { vi.stubEnv("OMEGA_EXPERIMENTS_SERVER", f.local.url); vi.stubEnv("OMEGA_EXPERIMENTS_TOKEN_FILE", f.flagFile); }
    const result = await f.run(...args, ...(source === "flag" ? ["--server", f.local.url, "--token-file", f.flagFile] : []));
    expect(result.code).toBe(0); noSecrets(result); expect(f.local.seen[0]?.authorization).toBe(`Bearer ${flagToken}`);
  });
  it.each(["no-connection", "unknown", "default"])("retains the refusal for %s", async (kind) => {
    const f = await fixture();
    if (kind === "no-connection") setProfileConnection(process.env, "active", undefined, f.requester); else vi.stubEnv("OMEGA_PROFILE", kind);
    const result = await f.run(...args);
    expect(result).toEqual({ code: 2, text: "", error: missingConnection }); noSecrets(result); noRequests(f);
  });
  it.each(["OMEGA_EXPERIMENTS_SERVER", "OMEGA_EXPERIMENTS_TOKEN_FILE"])("does not replace explicitly empty %s", async (field) => {
    const f = await fixture(); vi.stubEnv(field, "");
    const result = await f.run(...args); expect(result.code).toBe(2); noSecrets(result); noRequests(f);
  });
  const refusals = [
    ["symlink", "Profile token rule: symlinks are not allowed."],
    ["directory", "Profile token rule: a regular file is required."],
    ["permissions", "Profile token permission rule: group and other permission bits must be clear."],
    ["other", "Profile token namespace rule: a token inside another profile home is not allowed."],
    ["default", "Profile token namespace rule: a token inside another profile home is not allowed."],
    ["oversize", "Profile token size rule: the file must not exceed 4 KiB."],
    ["missing", "Profile token read rule: the file could not be safely read."],
  ] as const;
  it.each(refusals)("refuses unsafe profile token (%s) with its fixed T1 sentence", async (kind, sentence) => {
    const f = await fixture(); let file = f.tokenFile;
    if (kind === "symlink") { file = join(f.dir, "link"); await symlink(f.tokenFile, file); }
    if (kind === "directory") file = profileHome();
    if (kind === "permissions") await chmod(file, 0o644);
    if (kind === "other" || kind === "default") { file = join(profileHome(process.env, kind), "token"); await writeFile(file, profileToken, { mode: 0o600 }); }
    if (kind === "oversize") await writeFile(file, "x".repeat(4097));
    if (kind === "missing") file = join(f.dir, "missing");
    f.connection(file);
    const result = await f.run(...args);
    expect(result).toEqual({ code: 2, text: "", error: `experiment: ${sentence}\n` });
    expect(result.error).not.toContain(file); expect(regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, result.error.trimEnd())).toBe(false);
    noSecrets(result); noRequests(f);
  });
  it("still checks bearer grammar after a safe profile read", async () => {
    const f = await fixture(); await writeFile(f.tokenFile, "invalid token with spaces");
    const result = await f.run(...args);
    expect(result).toEqual({ code: 2, text: "", error: "experiment: Token file must contain one bearer token of at least 20 characters.\n" });
    noSecrets(result); noRequests(f);
  });
  it.each(["http-error", "invalid-json", "invalid-shape"] as const)("does not expose reflected tokens on %s paths", async (mode) => {
    const f = await fixture(mode);
    for (const format of [[], ["--json"]]) {
      const result = await f.run(...args, ...format);
      expect(result.code).toBe(1); expect(result.text).toBe(""); noSecrets(result);
      expect(result.error).toBe(mode === "http-error" ? "experiment: request_failed (HTTP 401)\n"
        : mode === "invalid-shape" ? "experiment: Invalid experiment response.\n"
        : "experiment: Request failed, timed out, returned invalid JSON, or token file could not be read.\n");
    }
    expect(f.local.seen).toHaveLength(2); expect(f.other.seen).toEqual([]);
  });
});
