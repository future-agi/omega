// A managed local deploy (the default) from an omega INSTALLED from its package, on a real Docker (run with
// OMEGA_LIVE_DOCKER=1 after `pnpm -r --sort build`). The CLI is packed with `pnpm pack:cli --no-build`, installed with
// `npm install -g --prefix` into a fresh prefix and HOME, and a fresh project's agent is deployed with
// `omega deploy --local-docker` and no --unmanaged. Then `status`, a run over HTTP answered by the scripted fake model
// (examples/journeys/agents/fake-model.mjs, on this host's Docker bridge gateway, so no provider is called), `stop`,
// `status` (exit 1), `start`, `status` and a second run. The runtime is built into a tag of its own, and the
// deployment, the tag and every scratch folder are removed at the end.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readLocalRecord } from "./local-record.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const JOURNEY = path.join(REPO, "examples", "journeys", "agents");
const NAME = `pkgmanaged-${process.pid}`;
const RUNTIME = `omega-pkgmanaged-runtime:${process.pid}`;
const REPLY = "Scripted reply from the local fake model. You said:";

interface Ran { readonly code: number; readonly out: string }

/** One command with its own exit code and its stdout and stderr together. */
function run(command: string, args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd: options.cwd, env: options.env ?? process.env, timeout: options.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? (error as unknown as { code: number }).code : 1;
        resolve({ code, out: `${stdout}${stderr}` });
      });
  });
}

describe.runIf(LIVE)("a managed local deploy from an omega installed from its package", () => {
  let work: string, project: string, omega: string, env: NodeJS.ProcessEnv, fake: ChildProcess | undefined, fakeUrl: string, fakeLog: string;

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "omega-pkg-managed-"));
    const packed = await run(process.execPath, [path.join(REPO, "scripts", "pack-cli.mjs"), "--no-build", "--out", path.join(work, "pack")], { cwd: REPO, timeoutMs: 600_000 });
    expect(packed.code, packed.out).toBe(0);
    const tarball = /^CLI tarball: (.+)$/m.exec(packed.out)?.[1]?.trim();
    expect(tarball, packed.out).toBeDefined();
    const home = path.join(work, "home");
    await mkdir(home, { recursive: true });
    // A fresh HOME and prefix: nothing of this checkout's own omega is on the installed one's path.
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const installed = await run(npm, ["install", "-g", "--prefix", path.join(work, "prefix"), tarball!], { env: { ...process.env, HOME: home }, timeoutMs: 300_000 });
    expect(installed.code, installed.out).toBe(0);
    omega = path.join(work, "prefix", "bin", "omega");
    const { OMEGA_STUDIO_DEPLOY_CONTROL_PLANE: _plane, OMEGA_CONTROL_PLANE_TOKEN: _token, ...rest } = process.env;
    env = { ...rest, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", OMEGA_FI_TRACING: "off" };
    project = path.join(work, "support-bot");
    await mkdir(project, { recursive: true });
    await copyFile(path.join(JOURNEY, "omega.agent.json"), path.join(project, "omega.agent.json"));
    // The container reaches this host on the bridge gateway; 127.0.0.1 inside it is the container itself.
    const gateway = await run("docker", ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"]);
    expect(gateway.code, gateway.out).toBe(0);
    fakeLog = path.join(work, "fake-model-requests.txt");
    fake = spawn(process.execPath, [path.join(JOURNEY, "fake-model.mjs"), gateway.out.trim(), "0", fakeLog], { stdio: ["ignore", "pipe", "inherit"] });
    fakeUrl = await new Promise<string>((resolve, reject) => {
      let said = "";
      fake!.stdout!.on("data", (chunk: Buffer) => {
        said += chunk.toString("utf8");
        const found = /listening on (http:\/\/\S+)/.exec(said);
        if (found !== null) resolve(found[1]!);
      });
      fake!.on("exit", (code) => reject(new Error(`the fake model exited (${code}): ${said}`)));
    });
  }, 900_000);

  afterAll(async () => {
    if (omega !== undefined && project !== undefined) await run(omega, ["deploy", "teardown", "--local-docker", "--name", NAME, "--yes"], { cwd: project, env, timeoutMs: 180_000 });
    await run("docker", ["image", "rm", RUNTIME]);
    fake?.kill();
    if (work !== undefined) await rm(work, { recursive: true, force: true });
  }, 300_000);

  const omegaIn = (args: readonly string[], timeoutMs = 120_000) => run(omega, args, { cwd: project, env, timeoutMs });
  const callRun = async (input: string) => {
    const deployment = readLocalRecord(project, NAME);
    expect(deployment).toBeDefined();
    const token = (await readFile(path.join(project, ".omega", "deploy", "local", NAME, "token"), "utf8")).trim();
    const response = await fetch(`http://127.0.0.1:${deployment!.port}/studio/v1/runs`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ input })
    });
    return { status: response.status, body: await response.json() as { status?: string; output?: unknown } };
  };

  it("deploys managed, answers a run, reports status, stops and starts", async () => {
    const deployed = await omegaIn(["deploy", "--local-docker", "--name", NAME, "--runtime-image", RUNTIME, "--env", `OLLAMA_HOST=${fakeUrl}`], 900_000);
    expect(deployed.out).not.toMatch(/installed from its package/);
    expect(deployed.code, deployed.out).toBe(0);
    expect(deployed.out).toContain(`Deployed ${NAME} revision 1 to local Docker`);
    expect(deployed.out).toContain("from this omega's own package");
    // Managed: the record names the boot container and its control credential.
    expect(readLocalRecord(project, NAME)?.managed?.containerId).toMatch(/^[0-9a-f]{64}$/);
    const labels = await run("docker", ["image", "inspect", "--format", "{{json .Config.Labels}}", RUNTIME]);
    expect(JSON.parse(labels.out)).toMatchObject({ "org.omega.runtime": "serve", "org.omega.runtime.contract": "7", "org.omega.runtime.source": "package" });

    const status = await omegaIn(["deploy", "status", "--local-docker", "--name", NAME]);
    expect(status.code, status.out).toBe(0);
    expect(status.out).toContain(`${NAME}: revision 1 running, health 200 ok`);

    const first = await callRun("Where is my order 42?");
    expect(first).toMatchObject({ status: 200, body: { status: "succeeded", output: `${REPLY} Where is my order 42?` } });
    expect(await readFile(fakeLog, "utf8")).toContain("POST /api/chat");

    const stopped = await omegaIn(["deploy", "stop", "--local-docker", "--name", NAME, "--yes"]);
    expect(stopped.code, stopped.out).toBe(0);
    expect(stopped.out).toContain(`Stopped ${NAME}`);
    const statusStopped = await omegaIn(["deploy", "status", "--local-docker", "--name", NAME]);
    expect(statusStopped.code, statusStopped.out).toBe(1);
    expect(statusStopped.out).toContain(`${NAME}: stopped at`);

    const started = await omegaIn(["deploy", "start", "--local-docker", "--name", NAME, "--yes"]);
    expect(started.code, started.out).toBe(0);
    expect(started.out).toContain(`Started ${NAME}`);
    const statusStarted = await omegaIn(["deploy", "status", "--local-docker", "--name", NAME]);
    expect(statusStarted.code, statusStarted.out).toBe(0);
    expect(statusStarted.out).toContain(`${NAME}: revision 1 running, health 200 ok`);
    const second = await callRun("And order 43?");
    expect(second).toMatchObject({ status: 200, body: { status: "succeeded", output: `${REPLY} And order 43?` } });
  }, 900_000);
});
