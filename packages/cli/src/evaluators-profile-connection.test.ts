import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import type { EvalJudgeSpec } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluatorsCommand } from "./evaluators-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import * as profileTokenReader from "./profile-token-file.js";
import { ownField, regExpTest } from "./own-fields.js";

const dirs: string[] = [], servers: Server[] = [];
const judge: EvalJudgeSpec = { kind: "output.contains", params: { text: "hello" } };
const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
afterEach(async () => {
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function endpoint() {
  const seen: { method: string; url: string; authorization: string | undefined; body: unknown }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const method = Object.hasOwn(req, "method") ? ownField(req, "method") ?? "" : "";
      seen.push({ method, url: Object.hasOwn(req, "url") ? ownField(req, "url") ?? "" : "",
        authorization: Object.hasOwn(req.headers, "authorization") ? ownField(req.headers, "authorization") : undefined,
        body: text ? JSON.parse(text) as unknown : undefined });
      res.writeHead(method === "POST" ? 201 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "greeting", version: 1, judge, description: profileToken }));
    });
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
async function fixture() {
  const root = resolve("../../.omega/tests/evaluators-profile-connection"); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_EVALUATORS_SERVER", undefined); vi.stubEnv("OMEGA_EVALUATORS_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); createProfile({ name: "other" }); setActiveProfile(process.env, "active");
  const requester = captureProfileRequester(), local = await endpoint(), other = await endpoint();
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, ` ${profileToken}\n`, { mode: 0o600 });
  await writeFile(envFile, envToken, { mode: 0o644 }); await chmod(envFile, 0o644);
  await writeFile(flagFile, flagToken, { mode: 0o644 }); await chmod(flagFile, 0o644);
  const connection = (token = tokenFile, server = local.url) => setProfileConnection(process.env, "active", { studioServer: server, tokenFile: token }, requester);
  connection();
  setProfileConnection(process.env, "other", { studioServer: other.url, tokenFile: join(dir, "absent") }, { name: "default", role: "operator" });
  const store = join(dir, "store");
  const run = async (...args: string[]) => {
    let text = "";
    const code = await evaluatorsCommand([...args, "--store", store], { stdout: (chunk) => { text += chunk; } });
    return { code, text };
  };
  const seed = async () => { await mkdir(store, { recursive: true }); await writeFile(join(store, "greeting.json"), JSON.stringify(judge)); };
  return { dir, store, local, other, tokenFile, envFile, flagFile, connection, run, seed, requester };
}
function safeRefusal(result: { code: number; text: string }, path: string, rule: string) {
  expect(result.code).toBe(2); expect(result.text.toLowerCase()).toContain(rule);
  expect(result.text).not.toContain(path); expect(result.text).not.toContain(profileToken);
  expect(regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, result.text.trimEnd())).toBe(false);
}

it("reads only the Studio tokenFile and never substitutes a controlPlaneTokenFile", async () => {
  const f = await fixture(), read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
  await chmod(f.flagFile, 0o600);
  const management = { studioServer: f.local.url, controlPlane: f.other.url, controlPlaneTokenFile: f.flagFile };
  setProfileConnection(process.env, "active", { ...management, tokenFile: f.tokenFile }, f.requester);
  expect((await f.run("pull", "greeting")).code).toBe(0);
  expect(read.mock.calls.map(([file]) => file)).toEqual([f.tokenFile]);
  expect(f.local.seen).toHaveLength(1);
  expect(f.local.seen[0]).toMatchObject({ method: "GET", url: "/studio/v1/evaluators/greeting", authorization: `Bearer ${profileToken}` });

  setProfileConnection(process.env, "active", management, f.requester);
  read.mockClear();
  expect((await f.run("pull", "greeting")).code).toBe(2);
  expect(read).not.toHaveBeenCalled();
  expect(f.local.seen).toHaveLength(1);
  expect(f.other.seen).toEqual([]);
});

describe("evaluator active-profile connection resolution", () => {
  it.each(["push", "pull"])("%s uses only the active profile and redacts its token", async (action) => {
    const f = await fixture(); if (action === "push") await f.seed();
    const result = await f.run(action, "greeting", "--json");
    expect(result.code).toBe(0); expect(result.text).not.toContain(profileToken);
    expect(JSON.parse(result.text)).toMatchObject({ name: "greeting", version: 1, description: "[redacted]" });
    expect(f.local.seen).toEqual([{ method: action === "push" ? "POST" : "GET",
      url: action === "push" ? "/studio/v1/evaluators" : "/studio/v1/evaluators/greeting",
      authorization: `Bearer ${profileToken}`, body: action === "push" ? { name: "greeting", judge } : undefined }]);
    expect(f.other.seen).toEqual([]);
    if (action === "pull") expect(JSON.parse(await readFile(join(f.store, "greeting.json"), "utf8"))).toEqual(judge);
  });
  it("OMEGA_PROFILE selects the active connection instead of the persisted pointer", async () => {
    const f = await fixture(); setActiveProfile(process.env, "other"); vi.stubEnv("OMEGA_PROFILE", "active");
    expect((await f.run("pull", "greeting")).code).toBe(0); expect(f.local.seen).toHaveLength(1); expect(f.other.seen).toEqual([]);
  });
  it.each([["env", "OMEGA_EVALUATORS_SERVER"], ["flag", "--server"]])("never sends the profile token to a %s server that is not the profile's", async (source) => {
    const f = await fixture(), flags: string[] = [];
    if (source === "env") vi.stubEnv("OMEGA_EVALUATORS_SERVER", `${f.local.url}/env`); else flags.push("--server", `${f.local.url}/flag`);
    const result = await f.run("pull", "greeting", ...flags);
    expect(result.code).toBe(2); expect(result.text).not.toContain(profileToken);
    expect(f.local.seen).toEqual([]); expect(f.other.seen).toEqual([]);
  });
  const precedence: [string, string, string, string][] = [
    ["env token only", "profile", "env", envToken],
    ["both env", "env", "env", envToken],
    ["flag token only", "profile", "flag", flagToken], ["both flags", "flag", "flag", flagToken],
    ["flag server with env token", "flag", "env", envToken], ["env server with flag token", "env", "flag", flagToken]
  ];
  it.each(precedence)("binds both fields to the same source: %s", async (_label, serverSource, tokenSource, token) => {
    const f = await fixture(), flags: string[] = [];
    if (serverSource !== "profile") vi.stubEnv("OMEGA_EVALUATORS_SERVER", serverSource === "flag" ? f.other.url : `${f.local.url}/env`);
    if (serverSource === "flag") flags.push("--server", `${f.local.url}/flag`);
    if (tokenSource !== "profile") vi.stubEnv("OMEGA_EVALUATORS_TOKEN_FILE", f.envFile);
    if (tokenSource === "flag") flags.push("--token-file", f.flagFile);
    if (serverSource !== tokenSource) {
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
      const result = await f.run("pull", "greeting", ...flags);
      expect(result.code).toBe(2); expect(result.text).not.toContain(token);
      expect(fetch).not.toHaveBeenCalled(); expect(f.other.seen).toEqual([]); expect(f.local.seen).toEqual([]); return;
    }
    const result = await f.run("pull", "greeting", ...flags);
    expect(result.code).toBe(0); expect(result.text).not.toContain(token);
    expect(f.local.seen[0]?.authorization).toBe(`Bearer ${token}`);
    const prefix = serverSource === "profile" ? "" : `/${serverSource}`;
    expect(f.local.seen[0]?.url).toBe(`${prefix}/studio/v1/evaluators/greeting`); expect(f.other.seen).toEqual([]);
  });
  it("preserves explicit symlink token semantics even when it is also the profile path", async () => {
    const f = await fixture(), link = join(f.dir, "link"); await symlink(f.flagFile, link); f.connection(link);
    const result = await f.run("pull", "greeting", "--server", f.local.url, "--token-file", link);
    expect(result.code).toBe(0); expect(f.local.seen[0]?.authorization).toBe(`Bearer ${flagToken}`);
  });
  it("preserves environment token semantics even when it is also the profile path", async () => {
    const f = await fixture(); f.connection(f.envFile); vi.stubEnv("OMEGA_EVALUATORS_SERVER", f.local.url); vi.stubEnv("OMEGA_EVALUATORS_TOKEN_FILE", f.envFile);
    expect((await f.run("pull", "greeting")).code).toBe(0); expect(f.local.seen[0]?.authorization).toBe(`Bearer ${envToken}`);
  });
  it("explicit connection works with an unknown active profile", async () => {
    const f = await fixture(); vi.stubEnv("OMEGA_PROFILE", "unknown");
    expect((await f.run("pull", "greeting", "--server", f.local.url, "--token-file", f.flagFile)).code).toBe(0);
  });
  it("retains the existing refusal when the active profile has no connection", async () => {
    const f = await fixture(); setProfileConnection(process.env, "active", undefined, f.requester);
    expect(await f.run("pull", "greeting")).toEqual({ code: 2, text: "error: invalid_evaluator: Set --server and --token-file, or OMEGA_EVALUATORS_SERVER and OMEGA_EVALUATORS_TOKEN_FILE.\n" });
    expect(f.local.seen).toEqual([]); expect(f.other.seen).toEqual([]);
  });
  it("does not silently replace an explicitly empty environment field", async () => {
    const f = await fixture(); vi.stubEnv("OMEGA_EVALUATORS_SERVER", "");
    expect((await f.run("pull", "greeting")).code).toBe(2); expect(f.local.seen).toEqual([]);
  });
  it.each(["symlink", "directory", "permissions", "other", "default", "oversize", "missing"])("refuses unsafe profile token (%s) before any request", async (kind) => {
    const f = await fixture(); let file = f.tokenFile, rule = "";
    if (kind === "symlink") { file = join(f.dir, "link"); await symlink(f.tokenFile, file); rule = "symlink"; }
    if (kind === "directory") { file = profileHome(); rule = "regular file"; }
    if (kind === "permissions") { await chmod(file, 0o644); rule = "permission"; }
    if (kind === "other" || kind === "default") {
      file = join(profileHome(process.env, kind), "token"); await writeFile(file, profileToken, { mode: 0o600 }); rule = "another profile";
    }
    if (kind === "oversize") { await writeFile(file, "x".repeat(4097)); rule = "4 kib"; }
    if (kind === "missing") { file = join(f.dir, "missing"); rule = "read"; }
    f.connection(file);
    safeRefusal(await f.run("pull", "greeting"), file, rule); expect(f.local.seen).toEqual([]);
  });
  it("still applies bearer grammar after safe profile reading", async () => {
    const f = await fixture(); await writeFile(f.tokenFile, "invalid token with spaces");
    safeRefusal(await f.run("pull", "greeting"), f.tokenFile, "bearer token"); expect(f.local.seen).toEqual([]);
  });
});
