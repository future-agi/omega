import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProfile, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { deployCommand, parseDeployArgs, type DeployArgs } from "./deploy-command.js";
import { deployListCommand } from "./deploy-list.js";
import { deployRemoteCommand } from "./deploy-remote.js";
import { deployRollbackCommand } from "./deploy-rollback.js";
import { ownField } from "./own-fields.js";

const NORMAL = "http://127.0.0.1:18341", LOCAL = "http://127.0.0.1:18342";
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function capture(env: NodeJS.ProcessEnv) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { env, print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); } } };
}

async function registry(controlPlane: string) {
  const root = resolve("../../.omega/profile-deploy-r5/tests"); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "followup-")); dirs.push(dir);
  const userHome = join(dir, "home"), home = join(userHome, ".omega"), env = { OMEGA_HOME: home };
  createProfile({ name: "work", env }); setActiveProfile(env, "work");
  const controlPlaneTokenFile = join(dir, "management-credential");
  await writeFile(controlPlaneTokenFile, "synthetic-management-bearer", { mode: 0o600 });
  const connection = { controlPlane, controlPlaneTokenFile };
  setProfileConnection(env, "work", connection);
  return { env, home, userHome };
}

const view = { id: "d1", name: "sample", revision: 2, liveRevision: 2, status: "live", url: null,
  studioUrl: null, message: null, urlReach: null, urlNote: null, revisions: [] };
function fakeManagement() {
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init === undefined ? "GET" : ownField(init, "method") ?? "GET";
    calls.push(`${method} ${url.href}`);
    if (method === "DELETE" && url.pathname === "/workspace/deployments/d1") {
      return Response.json({ deployment: { id: "d1", name: "sample" }, operation: { id: "op1", kind: "delete", status: "deleting",
        idempotencyKey: new Headers(init && ownField(init, "headers")).get("idempotency-key") } });
    }
    if (method === "POST" && url.pathname === "/workspace/deployments/d1/revisions/1/rollback") return Response.json({ ...view, status: "deploying" });
    if (method === "GET" && url.pathname === "/workspace/deployments") return Response.json({ deployments: [view] });
    if (method === "GET" && url.pathname === "/workspace/deployments/d1") return Response.json(view);
    throw new Error("Unexpected synthetic management request");
  });
  return calls;
}

describe("deploy management follow-ups", () => {
  it.each(["rollback", "teardown"])("suppresses %s replay from a different registry with the same profile name", async (action) => {
    const normal = await registry(NORMAL), local = await registry(LOCAL);
    vi.stubEnv("OMEGA_HOME", normal.home);
    const calls = fakeManagement(), run = capture(local.env);
    expect(await deployCommand([action, ...(action === "rollback" ? ["1"] : []), "--yes", "--name", "sample"], run.io)).toBe(0);
    expect(calls).toEqual([`GET ${LOCAL}/workspace/deployments`, ...(action === "rollback"
      ? [`GET ${LOCAL}/workspace/deployments/d1`, `POST ${LOCAL}/workspace/deployments/d1/revisions/1/rollback`]
      : [`DELETE ${LOCAL}/workspace/deployments/d1`])]);
    expect(run.out.join("\n")).toContain("accepted");
    const text = [...run.out, ...run.err].join("\n");
    for (const hidden of ["omega deploy status", local.home, LOCAL, NORMAL]) expect(text).not.toContain(hidden);
  });

  it.each(["invocation only", "process only", "both equal", "empty invocation", "empty process", "neither"])(
    "checks presence, not resolved registry path, for pending rollback and teardown: %s", async (setting) => {
      const profile = await registry(LOCAL);
      vi.stubEnv("HOME", profile.userHome);
      vi.stubEnv("OMEGA_HOME", setting === "process only" || setting === "both equal" ? profile.home : setting === "empty process" ? "" : undefined);
      const env = setting === "invocation only" || setting === "both equal" ? profile.env : setting === "empty invocation" ? { OMEGA_HOME: "" } : {};
      fakeManagement();
      for (const action of [["rollback", "1"], ["teardown"]]) {
        const run = capture(env);
        expect(await deployCommand([...action, "--yes", "--name", "sample"], run.io)).toBe(0);
        const text = [...run.out, ...run.err].join("\n");
        expect(text.includes("accepted")).toBe(true);
        if (setting === "neither") expect(text.includes("omega deploy status --profile-only 'work' --name 'sample'")).toBe(true);
        else {
          expect(text.includes("omega deploy status")).toBe(false);
          expect(text.includes("OMEGA_HOME")).toBe(true);
          expect(text.includes(profile.home)).toBe(false);
        }
      }
    });

  it("suppresses the status replay from a CLI launched with a shell-local OMEGA_HOME", async () => {
    const server = createServer((request, response) => {
      const route = `${request.method} ${request.url}`;
      const body = route === "GET /workspace/deployments" ? { deployments: [view] }
        : route === "GET /workspace/deployments/d1" ? view
        : route === "POST /workspace/deployments/d1/revisions/1/rollback" ? { ...view, status: "deploying" } : undefined;
      response.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    try {
      await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
      const address = server.address(); if (address === null || typeof address === "string") throw new Error("Expected loopback address");
      const profile = await registry(`http://127.0.0.1:${address.port}`);
      const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
      const argv = [cli, "deploy", "rollback", "1", "--yes", "--name", "sample"];
      const shellHome = join(profile.userHome, "shell"); await mkdir(shellHome);
      const env = { HOME: shellHome, OMEGA_HOME: profile.home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
      const result = await new Promise<{ success: boolean; text: string }>((done) => {
        execFile(process.execPath, argv, { cwd: profile.userHome, env, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" },
          (error, stdout, stderr) => done({ success: error === null, text: `${stdout}\n${stderr}` }));
      });
      expect(result.success).toBe(true); expect(result.text.includes("accepted")).toBe(true);
      expect(result.text.includes("omega deploy status")).toBe(false); expect(result.text.includes("OMEGA_HOME")).toBe(true);
      expect(result.text.includes(profile.home)).toBe(false);
    } finally {
      await new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); });
    }
  }, 25_000);

  it("ignores a malformed regional map and competing implicit target for pinned status", async () => {
    const profile = await registry(LOCAL), setup = capture(profile.env);
    expect(await deployCommand(["target", "add", "other", "--control-plane", NORMAL, "--token-file", join(profile.home, "unused")], setup.io)).toBe(0);
    const run = capture({ ...profile.env, OMEGA_DEPLOY_TARGET: "other", OMEGA_DEPLOY_REGION_ENDPOINTS: "not json" }), calls = fakeManagement();
    expect(await deployCommand(["status", "--watch", "--profile-only", "work", "--name", "sample"], run.io)).toBe(0);
    expect(calls).toEqual([`GET ${LOCAL}/workspace/deployments`, `GET ${LOCAL}/workspace/deployments/d1`]);
  });

  it("prints the pending teardown replay as a complete, unpunctuated command line", async () => {
    fakeManagement();
    const run = capture({ OMEGA_CONTROL_PLANE_TOKEN: "synthetic-management-bearer" });
    expect(await deployCommand(["teardown", "--control-plane", LOCAL, "--name", "sample", "--yes"], run.io)).toBe(0);
    expect(run.out).toContain(`omega deploy status --control-plane '${LOCAL}' --name 'sample'`);
  });

  it.each([401, 403])("points both management clients at the profile credential on HTTP %i", async (status) => {
    const run = capture({ OMEGA_CONTROL_PLANE_TOKEN: "synthetic-management-bearer" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}, { status }));
    for (const action of ["status", "list"] as const) {
      const parsed: DeployArgs = { ...parseDeployArgs([action, "--control-plane", LOCAL, "--name", "sample"], process.cwd(), run.io.env),
        connectionSource: "profile", connectionProfile: "work" };
      await expect((action === "status" ? deployRemoteCommand : deployListCommand)(parsed, run.io)).rejects.toThrow(
        "Check the profile's controlPlaneTokenFile and workspace permissions.");
    }
  });

  it("requires rollback confirmation even if a direct caller supplies a different action", async () => {
    const run = capture({});
    const parsed = parseDeployArgs(["rollback", "1", "--control-plane", LOCAL, "--token-file", "/missing/synthetic-token", "--name", "sample"], process.cwd(), run.io.env);
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No request expected"));
    await expect(deployRollbackCommand({ ...parsed, action: "status" }, run.io)).rejects.toThrow("Repeat with --yes to confirm.");
    expect(fetch).not.toHaveBeenCalled();
  });
});
