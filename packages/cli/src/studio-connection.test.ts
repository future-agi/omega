import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProfile, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { datasetsCommand } from "./datasets-command.js";
import { evaluatorsCommand } from "./evaluators-command.js";
import { experimentRemoteCommand } from "./experiment-remote.js";
import { readProfileTokenFile } from "./profile-token-file.js";

// Keep registry reads functional during profile setup; measure command I/O after setup.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});
// Count both token readers. No credential file is created, even in the regression cases.
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(), open: vi.fn(fs.open) };
});
vi.mock("./profile-token-file.js", async (original) => ({ ...await original<typeof import("./profile-token-file.js")>(), readProfileTokenFile: vi.fn() }));

async function listener(body: unknown) {
  let requests = 0;
  const seen: { method: string | undefined; url: string | undefined; auth: string | undefined }[] = [];
  const server = createServer((req, res) => {
    requests++; seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
  return { url: `http://127.0.0.1:${address.port}`, count: () => requests, seen, close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }) };
}
const listeners: Awaited<ReturnType<typeof listener>>[] = [], dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(listeners.splice(0).map(server => server.close()));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
const families = [
  { command: "datasets", prefix: "OMEGA_DATASETS", error: "error: invalid_request: ", route: "datasets", body: { protocol: "studio-datasets/1", location: null, datasets: [] } },
  { command: "experiment", prefix: "OMEGA_EXPERIMENTS", error: "experiment: ", route: "experiments", body: { protocol: "studio-experiments/1", experiments: [] } },
  { command: "evaluators", prefix: "OMEGA_EVALUATORS", error: "error: invalid_evaluator: ", route: "evaluators/sample", body: { name: "sample", version: 1, judge: { kind: "output.contains", params: { text: "ok" } } } },
] as const;
const pairs = [
  ["flag", "flag"], ["flag", "env"], ["flag", "profile"],
  ["env", "flag"], ["env", "env"], ["env", "profile"],
  ["profile", "flag"], ["profile", "env"], ["profile", "profile"],
] as const;

const flagMismatch = {
  server: "--server needs --token-file. Environment and profile tokens cannot be used with a flag server.",
  token: "--token-file needs --server. A flag token cannot be used with an environment or profile server.",
};
function observeFiles() {
  const ordinary = vi.mocked(readFile).mockReset(), secure = vi.mocked(readProfileTokenFile).mockReset();
  const sync = vi.mocked(readFileSync).mockClear(), opens = vi.mocked(open).mockClear();
  const expectNoAccess = () => {
    for (const spy of [sync, opens, ordinary, secure]) expect(spy.mock.calls.length).toBe(0);
  };
  return { ordinary, secure, sync, expectNoAccess };
}

describe("Studio write paths", () => {
  describe.each([families[0], families[2]])("$command mixed write credentials", ({ command, prefix, error }) => {
    it.each(["server", "token"] as const)("refuses a flag %s and the complementary env field before any I/O", async flagHalf => {
      const root = resolve("../../.omega/studio-connection/fixtures"); await mkdir(root, { recursive: true });
      const dir = await mkdtemp(join(root, "write-")); dirs.push(dir);
      vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
      vi.stubEnv(`${prefix}_SERVER`, flagHalf === "token" ? "https://env.invalid" : undefined);
      vi.stubEnv(`${prefix}_TOKEN_FILE`, flagHalf === "server" ? join(dir, "env") : undefined);
      const flags = flagHalf === "server" ? ["--server", "https://flag.invalid"] : ["--token-file", join(dir, "flag")];
      const files = observeFiles();
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
      let text = "";
      const io = { stdout: (chunk: string) => { text += chunk; } };
      const code = command === "datasets" ? await datasetsCommand(["delete", "sample", "--yes", ...flags], io)
        : await evaluatorsCommand(["push", "sample", "--store", dir, ...flags], io);
      expect({ code, text }).toEqual({ code: 2, text: `${error}${flagMismatch[flagHalf]}\n` });
      files.expectNoAccess(); expect(fetch.mock.calls.length).toBe(0);
    });
  });

  it("sends an env-backed evaluator POST with the selected body and bearer", async () => {
    const root = resolve("../../.omega/studio-connection/fixtures"); await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "push-")); dirs.push(dir);
    const judge = { kind: "output.contains", params: { text: "hello" } }, sample = "fixture-only-no-credential";
    await writeFile(join(dir, "sample.json"), JSON.stringify(judge));
    const tokenFile = join(dir, "env"); vi.stubEnv("OMEGA_EVALUATORS_SERVER", "http://127.0.0.1/env"); vi.stubEnv("OMEGA_EVALUATORS_TOKEN_FILE", tokenFile);
    const ordinary = vi.mocked(readFile).mockReset().mockResolvedValue(sample), secure = vi.mocked(readProfileTokenFile).mockReset();
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ name: "sample", judge, version: 1 }, { status: 201 }));
    expect(await evaluatorsCommand(["push", "sample", "--description", "Greeting", "--store", dir], { stdout: () => undefined })).toBe(0);
    expect(ordinary.mock.calls.map(([file]) => file)).toEqual([tokenFile]); expect(secure).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [target, init] = fetch.mock.calls[0]!;
    expect(String(target)).toBe("http://127.0.0.1/env/studio/v1/evaluators"); expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization") === `Bearer ${sample}`).toBe(true);
    expect(JSON.parse(String(init?.body))).toEqual({ name: "sample", judge, description: "Greeting" });
  });
});

describe.each(families)("$command Studio connection", ({ command, prefix, error, route, body }) => {
  it.each(pairs)("server from %s, token from %s", async (serverSource, tokenSource) => {
    const root = resolve("../../.omega/studio-connection/fixtures"); await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
    const a = await listener(body); listeners.push(a);
    const b = await listener(body); listeners.push(b);
    const files = { flag: join(dir, "flag"), env: join(dir, "env"), profile: join(dir, "profile") };
    vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    setProfileConnection(process.env, "active", { studioServer: `${a.url}/profile`, tokenFile: files.profile });
    // A flag overriding the environment competes with a *complete* env pair, not just a lone field.
    const envServer = serverSource === "env" || (serverSource === "flag" && tokenSource !== "profile");
    const envToken = tokenSource === "env" || (tokenSource === "flag" && serverSource !== "profile");
    vi.stubEnv(`${prefix}_SERVER`, envServer ? `${a.url}/env` : undefined);
    vi.stubEnv(`${prefix}_TOKEN_FILE`, envToken ? files.env : undefined);
    const flags = [...(serverSource === "flag" ? ["--server", b.url] : []), ...(tokenSource === "flag" ? ["--token-file", files.flag] : [])];
    const matched = serverSource === tokenSource;
    const { ordinary, secure, sync, expectNoAccess } = observeFiles();
    ordinary.mockRejectedValue(new Error("Unexpected file read")); secure.mockRejectedValue(new Error("Unexpected profile file read"));
    if (matched) (tokenSource === "profile" ? secure : ordinary).mockResolvedValue("fixture-only-no-credential");
    const dest = serverSource === "flag" ? b.url : `${a.url}/${serverSource}`;
    const localFetch = globalThis.fetch;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      // Only the selected local fixture is reachable; the command's own RequestInit (method, headers) is forwarded intact.
      if (!matched || !String(input).startsWith(`${dest}/studio/v1/`)) throw new Error("Unexpected request");
      return localFetch(input, init);
    });
    let text = "";
    const capture = (chunk: string | Uint8Array) => { text += String(chunk); return true; };
    const code = command === "datasets" ? await datasetsCommand(["list", ...flags], { stdout: capture })
      : command === "experiment" ? await experimentRemoteCommand(["list", ...flags], { stdout: { write: capture }, stderr: { write: capture } })
      : await evaluatorsCommand(["pull", "sample", "--store", join(dir, "store"), ...flags], { stdout: capture });
    if (!matched) {
      const reason = serverSource === "flag" ? flagMismatch.server
        : tokenSource === "flag" ? flagMismatch.token
        : tokenSource === "env" ? `Set ${prefix}_SERVER to use ${prefix}_TOKEN_FILE. An environment token cannot be used with a profile server.`
        : `${prefix}_SERVER needs ${prefix}_TOKEN_FILE. A profile token cannot be used with an environment server.`;
      expectNoAccess();
      expect({ code, text, fetches: fetch.mock.calls.length, requests: a.count() + b.count() })
        .toEqual({ code: 2, text: `${error}${reason}\n`, fetches: 0, requests: 0 });
    } else {
      expect(code).toBe(0);
      expect(sync.mock.calls.some(([file]) => file === join(dir, "home", "profiles.json"))).toBe(tokenSource === "profile");
      expect(secure.mock.calls.map(([file]) => file)).toEqual(tokenSource === "profile" ? [files.profile] : []);
      expect(ordinary.mock.calls.map(([file]) => file)).toEqual(tokenSource === "profile" ? [] : [files[tokenSource]]);
      expect([fetch.mock.calls.length, a.count(), b.count()]).toEqual(serverSource === "flag" ? [1, 0, 1] : [1, 1, 0]);
      // The selected server receives exactly one GET under its own Studio prefix, carrying the selected source's bearer.
      const hit = serverSource === "flag" ? b : a, path = `${serverSource === "flag" ? "" : `/${serverSource}`}/studio/v1/${route}`;
      expect(hit.seen.map(request => [request.method, request.url])).toEqual([["GET", path]]);
      expect(hit.seen[0]?.auth === "Bearer fixture-only-no-credential").toBe(true);
    }
  });

  const flagFile = "flag-fixture", envFile = "env-fixture", server = "https://env.invalid";
  const missing = `Set --server and --token-file, or ${prefix}_SERVER and ${prefix}_TOKEN_FILE.`;
  const missingFlag = (flag: string) => command === "experiment" ? "An experiment option is missing its value." : `Missing value for ${flag}.`;
  it.each([
    ["empty env server alone", "", undefined, [], missing],
    ["empty env token alone", undefined, "", [], missing],
    ["empty env server with a token file", "", envFile, [], missing],
    ["empty env token with a server", server, "", [], missing],
    ["empty flag server", server, envFile, ["--server", ""], missingFlag("--server")],
    ["empty flag token", server, envFile, ["--token-file", ""], missingFlag("--token-file")],
    ["flags over partial env", server, undefined, [], undefined],
  ] as const)("%s over viable lower tiers", async (_label, envServer, envToken, partialFlags, reason) => {
    const root = resolve("../../.omega/studio-connection/fixtures"); await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "precedence-")); dirs.push(dir);
    vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    setProfileConnection(process.env, "active", { studioServer: "https://profile.invalid", tokenFile: join(dir, "profile") });
    vi.stubEnv(`${prefix}_SERVER`, envServer); vi.stubEnv(`${prefix}_TOKEN_FILE`, envToken);
    const local = reason === undefined ? await listener(body) : undefined;
    if (local) listeners.push(local);
    const flags = local ? ["--server", `${local.url}/flag`, "--token-file", flagFile] : partialFlags;
    const { ordinary, secure, expectNoAccess } = observeFiles();
    ordinary.mockResolvedValue("fixture-only-no-credential"); secure.mockResolvedValue("fixture-only-no-credential");
    const realFetch = globalThis.fetch, fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (!local || String(input) !== `${local.url}/flag/studio/v1/${route}`) throw new Error("Unexpected request");
      return realFetch(input, init);
    });
    let text = "";
    const capture = (chunk: string | Uint8Array) => { text += String(chunk); return true; };
    const code = command === "datasets" ? await datasetsCommand(["list", ...flags], { stdout: capture })
      : command === "experiment" ? await experimentRemoteCommand(["list", ...flags], { stdout: { write: capture }, stderr: { write: capture } })
      : await evaluatorsCommand(["pull", "sample", "--store", join(dir, "store"), ...flags], { stdout: capture });
    if (reason !== undefined) {
      expect({ code, text }).toEqual({ code: 2, text: `${error}${reason}\n` });
      expectNoAccess(); expect(fetch.mock.calls.length).toBe(0);
    } else {
      expect(code).toBe(0); expect(secure).not.toHaveBeenCalled();
      expect(ordinary.mock.calls.map(([file]) => file)).toEqual([flagFile]);
      expect(fetch.mock.calls.length).toBe(1); expect(local?.count()).toBe(1);
    }
  });

  // Complementary partial tiers: one flag plus the OTHER half from the environment must not merge into a pair.
  it.each([
    ["--server with only the env token file", "server"],
    ["--token-file with only the env server", "token"],
  ] as const)("%s is refused before any read or request", async (_label, flagHalf) => {
    const root = resolve("../../.omega/studio-connection/fixtures"); await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "partial-")); dirs.push(dir);
    const a = await listener(body); listeners.push(a);
    vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
    vi.stubEnv(`${prefix}_SERVER`, flagHalf === "token" ? `${a.url}/env` : undefined);
    vi.stubEnv(`${prefix}_TOKEN_FILE`, flagHalf === "server" ? join(dir, "env") : undefined);
    const flags = flagHalf === "server" ? ["--server", a.url] : ["--token-file", join(dir, "flag")];
    const { expectNoAccess } = observeFiles();
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
    let text = "";
    const capture = (chunk: string | Uint8Array) => { text += String(chunk); return true; };
    const code = command === "datasets" ? await datasetsCommand(["list", ...flags], { stdout: capture })
      : command === "experiment" ? await experimentRemoteCommand(["list", ...flags], { stdout: { write: capture }, stderr: { write: capture } })
      : await evaluatorsCommand(["pull", "sample", "--store", join(dir, "store"), ...flags], { stdout: capture });
    expectNoAccess();
    expect({ code, text, fetches: fetch.mock.calls.length, requests: a.count() })
      .toEqual({ code: 2, text: `${error}${flagMismatch[flagHalf]}\n`, fetches: 0, requests: 0 });
  });
});
