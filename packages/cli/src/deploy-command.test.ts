import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTROL_PLANE_TIMEOUT_S, DEPLOY_FLAGS, deployCommand, deployHelp, futureAgiPlatformHost, LOCAL_HEALTH_TIMEOUT_S, localDockerOptions, parseDeployArgs, parseEnvFile
} from "./deploy-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

function io(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { print: (line: string) => out.push(line), printError: (line: string) => err.push(line), env } };
}

describe("omega deploy arguments", () => {
  it("needs a target, and documents every flag", () => {
    expect(() => parseDeployArgs([])).toThrow("needs a target: --local-docker, or --control-plane");
    expect(() => parseDeployArgs(["--control-plane", "https://cp.example"])).toThrow("needs --token-file");
    expect(() => parseDeployArgs(["--control-plane", "https://cp.example", "--token-file", "t", "--env-file", ".env"]))
      .toThrow("--env-file is for --local-docker; for a control plane, name the dotenv file in langgraph.json (\"env\": \".env\") to send its values as secrets, or pass --secret NAME for a secret its store holds.");
    // A remote action that sends no values is not told how to send them.
    expect(() => parseDeployArgs(["logs", "--control-plane", "https://cp.example", "--token-file", "t", "--name", "demo", "--env-file", ".env"]))
      .toThrow("--env-file is for omega deploy --local-docker and omega deploy env set; omega deploy logs takes none.");
    expect(() => parseDeployArgs(["status"])).toThrow("add --local-docker");
    expect(() => parseDeployArgs(["bundle"])).toThrow("needs --out");
    expect(() => parseDeployArgs(["--local-docker", "--env", "nope"])).toThrow("--env takes NAME=value");
    expect(() => parseDeployArgs(["--local-docker", "--secret", "bad name"])).toThrow("not an environment variable name");
    // Variables the deployment sets itself cannot be overridden by a setting or a secret.
    expect(() => parseDeployArgs(["--local-docker", "--env", "OMEGA_SERVE_TOKEN=x"])).toThrow("set by the deployment itself");
    expect(() => parseDeployArgs(["--local-docker", "--secret", "OMEGA_DEPLOY_REVISION"])).toThrow("set by the deployment itself");
    expect(parseDeployArgs(["--local-docker", "--env", "A=b=c", "--secret", "S", "--no-studio", "--port", "4242"]))
      .toMatchObject({ action: "deploy", target: "local-docker", env: { A: "b=c" }, secrets: ["S"], studio: false, port: 4242 });
    expect(parseDeployArgs(["teardown", "--local-docker", "--keep-data"])).toMatchObject({ action: "teardown", keepData: true });
    for (const flag of DEPLOY_FLAGS) expect(deployHelp()).toContain(flag.names[0]);
  });

  it("passes --timeout to the local Docker deploy's health wait, and says what each target waits by default", () => {
    const resolved = { projectPath: FIXTURE, name: "serve-fixture", secrets: {}, log: () => undefined };
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--timeout", "7"]), resolved).healthTimeoutMs).toBe(7_000);
    expect(localDockerOptions(parseDeployArgs(["--local-docker"]), resolved).healthTimeoutMs).toBe(LOCAL_HEALTH_TIMEOUT_S * 1000);
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--port", "4242", "--runtime-image", "acme/rt:1", "--no-studio"]), resolved))
      .toMatchObject({ projectPath: FIXTURE, name: "serve-fixture", port: 4242, runtimeImage: "acme/rt:1", studio: false, rebuildRuntime: false });
    const timeout = DEPLOY_FLAGS.find((flag) => flag.names[0] === "--timeout")!.help;
    expect(timeout).toContain(`default ${CONTROL_PLANE_TIMEOUT_S} with --control-plane`);
    expect(timeout).toContain(`${LOCAL_HEALTH_TIMEOUT_S} with --local-docker: the wait for the new revision's /health`);
  });

  it("refuses a control plane URL with credentials in it before printing it", async () => {
    expect(() => parseDeployArgs(["--control-plane", "https://u:p@cp.example", "--token-file", "t"])).toThrow("without credentials");
    const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-cli-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, "cp.token"), `${mintServeToken()}\n`, { mode: 0o600 });
    const run = io();
    expect(await deployCommand(["--project", FIXTURE, "--control-plane", "https://u:p@example.com", "--token-file", path.join(dir, "cp.token")], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("--control-plane takes a base URL without credentials");
    expect([...run.out, ...run.err].join("\n")).not.toContain("u:p");
  });

  it("reads an env file as NAME=value lines", () => {
    expect(parseEnvFile("# c\nA=1\nexport B=\"two words\"\n\nC='x'\n")).toEqual({ A: "1", B: "two words", C: "x" });
    expect(() => parseEnvFile("not a line\n")).toThrow("is not NAME=value");
  });
});

describe("omega deploy", () => {
  it("bundle writes the deterministic bundle and prints its digest", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-cli-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const first = io();
    expect(await deployCommand(["bundle", "--project", FIXTURE, "--out", path.join(dir, "a.tar.gz"), "--json"], first.io)).toBe(0);
    const second = io();
    expect(await deployCommand(["bundle", "--project", FIXTURE, "--out", path.join(dir, "b.tar.gz"), "--json"], second.io)).toBe(0);
    const a = JSON.parse(first.out.join("\n"));
    const b = await readFile(path.join(dir, "b.tar.gz"));
    expect(createHash("sha256").update(b).digest("hex")).toBe(a.sha256);
    expect(a.files).toContain("omega.studio.json");
  });

  it("deploys through a control plane: secrets by name only, status lines, and the live URL", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-cli-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const project = path.join(dir, "project");
    await cp(FIXTURE, project, { recursive: true });
    const token = mintServeToken();
    await writeFile(path.join(dir, "cp.token"), `${token}\n`, { mode: 0o600 });
    let body = "";
    let gets = 0;
    const server: Server = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk) => { text += chunk; });
      req.on("end", () => {
        if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
        if (req.method === "POST") body = text;
        else gets += 1;
        const live = req.method === "GET" && gets >= 2;
        res.writeHead(req.method === "POST" ? 202 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "d1", name: "serve-fixture", revision: 2, status: live ? "live" : "building", url: live ? "https://d1.example" : null, studioUrl: null }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const run = io({ SERVE_FIXTURE_SECRET: "must-not-travel" });
    const code = await deployCommand(["--project", project, "--control-plane", `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      "--token-file", path.join(dir, "cp.token"), "--secret", "SERVE_FIXTURE_SECRET", "--env", "SERVE_FIXTURE_GREETING=hi"], run.io);
    expect(run.err).toEqual([]);
    expect(code).toBe(0);
    expect(run.out.join("\n")).toContain("Deployed serve-fixture revision 2: live");
    expect(run.out.join("\n")).toContain("https://d1.example");
    expect(run.out.join("\n")).toContain("revision 2: building");
    expect(body).not.toContain("must-not-travel");
    expect(JSON.parse(body)).toMatchObject({ name: "serve-fixture", secretRefs: ["SERVE_FIXTURE_SECRET"], env: { SERVE_FIXTURE_GREETING: "hi" } });
  });

  it("refuses a project it cannot deploy before calling anything", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "omega-deploy-empty-"));
    cleanups.push(() => rm(empty, { recursive: true, force: true }));
    const run = io();
    expect(await deployCommand(["--project", empty, "--local-docker"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("has no omega.studio.json");
  });
});

describe("omega deploy --control-plane <a futureagi.com host>", () => {
  // The exact availability sentence and supported install/bundle lines; no unshipped deploy command.
  it("no longer refuses a futureagi.com control plane: it runs the platform flow (key pair file required, exit 2)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    cleanups.push(async () => { fetchSpy.mockRestore(); });
    for (const url of ["https://api.futureagi.com", "https://app.futureagi.com/omega/api", "https://futureagi.com", "https://API.FutureAGI.com"]) {
      const run = io({ OMEGA_PLATFORM_FA_URL: new URL(url).origin }); // the sign-in origin; without it: not configured, exit 1
      const code = await deployCommand(["--project", FIXTURE, "--control-plane", url], run.io);
      const said = run.err.join("\n");
      expect(code, url).toBe(2);
      expect(run.out, url).toEqual([]);
      expect(said, url).not.toContain("will be available in the Future AGI SDK");
      expect(said, url).not.toContain("does not take omega deploy --control-plane");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(() => parseDeployArgs(["--control-plane", "https://api.futureagi.com", "--token-file", "t"], process.cwd(), { OMEGA_PLATFORM_FA_URL: "https://api.futureagi.com" })).not.toThrow();
  });

  it("matches futureagi.com and the names under it, and nothing else", () => {
    expect(futureAgiPlatformHost("https://api.futureagi.com")).toBe("api.futureagi.com");
    expect(futureAgiPlatformHost("https://a.b.futureagi.com:8443/x")).toBe("a.b.futureagi.com");
    expect(futureAgiPlatformHost("https://FUTUREAGI.COM.")).toBe("futureagi.com");
    for (const other of [
      "https://futureagi.com.evil.example", "https://notfutureagi.com", "https://futureagi.co", "https://api.future-agi.com",
      "https://omega.acme.example/api", "http://127.0.0.1:4000", "http://localhost:4000", "https://example.com/futureagi.com", "not a url", ""
    ]) {
      expect(futureAgiPlatformHost(other), other).toBeUndefined();
    }
  });

  it("keeps every other control plane, local or self-hosted, as before", () => {
    for (const url of ["https://omega.acme.example/api", "https://futureagi.com.evil.example", "https://notfutureagi.com", "http://127.0.0.1:4000", "http://localhost:4000"]) {
      expect(parseDeployArgs(["--control-plane", url, "--token-file", "t"]), url).toMatchObject({ action: "deploy", target: "control-plane", controlPlane: url });
      expect(() => parseDeployArgs(["--control-plane", url]), url).toThrow("--control-plane needs --token-file");
    }
    expect(() => parseDeployArgs(["--control-plane", "http://omega.acme.example", "--token-file", "t"])).toThrow("must use https");
    expect(deployHelp()).not.toContain("will be available in the Future AGI SDK");
    expect(deployHelp()).not.toContain("futureagi deployments");
    expect(deployHelp()).not.toContain("2026-11-12");
  });
});
