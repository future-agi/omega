import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";

/**
 * LIVE: the repository's Docker image, built from this checkout, runs as the unprivileged `node` user and
 * answers a request from a real vendor, on every vendor the machine has a key for:
 *
 *   - the image runs `omega run --backend <vendor> --model <id>` in a container with the key passed by name
 *     (`-e NAME`, so its value is never on a command line) on a read-only root file system with every
 *     capability dropped;
 *   - the same image serves `omega web --backend <vendor>` on a published loopback port, a browser turn is
 *     answered by the model, and `docker stop` ends it with exit 0.
 *
 * OMEGA_R2_OLLAMA_PORT is the host port the container reaches Ollama on (default 11434; a Colima VM that cannot see the
 * host's loopback needs a forward). It needs OMEGA_DOCKER_LIVE=1 and a Docker daemon (DOCKER_HOST or the default socket). OMEGA_R2_DOCKER_IMAGE=<tag> reuses an
 * image; otherwise the test builds one and removes it. Containers are named omega-r2-deploy-cli-*, carry a
 * memory limit, and are removed at the end.
 *
 *   OMEGA_DOCKER_LIVE=1 OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/cli exec vitest run src/docker-image.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[docker-image.live] ${liveMatrixSummary(matrix)}`);

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const QUESTION = "Which city is the capital of France? Reply with one short sentence that names the city.";
// Opt-in: building the image takes minutes, so a default test run never starts it.
const dockerUp = process.env.OMEGA_DOCKER_LIVE === "1" && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const built = process.env.OMEGA_R2_DOCKER_IMAGE === undefined;
const tag = process.env.OMEGA_R2_DOCKER_IMAGE ?? `omega-r2-deploy-cli-img:${process.pid}`;
// Under the checkout, because Colima shares the home directory with its VM and not the temp dir.
let work = "";
const containers: string[] = [];
/** `--max-output-tokens` per vendor whose account limits output (see deploy-surfaces.live.test.ts). */
const OUTPUT_CAP: Readonly<Record<string, string>> = { groq: "512", openrouter: "256", cohere: "512" };
const capFlags = (vendor: string): string[] => (OUTPUT_CAP[vendor] !== undefined ? ["--max-output-tokens", OUTPUT_CAP[vendor]!] : []);

function docker(args: readonly string[], timeout = 170_000) {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { code: result.status, out: result.stdout ?? "", err: result.stderr ?? "" };
}

/** Exchanges the one-time launch token the container printed (`running at <url>/?token=...`) for its session cookie. */
async function webSession(name: string, port: string | undefined): Promise<string> {
  const printed = /running at (http:\/\/\S+)/.exec(docker(["logs", name]).out)?.[1];
  expect(printed, "omega web printed its launch address").toBeDefined();
  const token = new URL(printed!).searchParams.get("token") ?? "";
  const exchanged = await fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`, { redirect: "manual" });
  expect(exchanged.status, "the printed launch token grants the session").toBe(303);
  return (exchanged.headers.get("set-cookie") ?? "").split(";")[0]!;
}

/** Flags that hand the vendor's variables to the container by name, mount a Vertex key, and reach a host Ollama. */
function vendorFlags(vendor: string, envKeys: readonly string[]): string[] {
  const flags: string[] = [];
  for (const name of new Set([...envKeys.filter((key) => key !== "OMEGA_VERTEX_CREDS"), "AWS_REGION"])) {
    if ((process.env[name] ?? "") !== "") flags.push("-e", name);
  }
  const vertexKey = process.env.OMEGA_VERTEX_CREDS;
  if (vendor === "vertex" && vertexKey !== undefined && vertexKey !== "") flags.push("-v", `${vertexKey}:/run/vertex-key.json:ro`, "-e", "OMEGA_VERTEX_CREDS=/run/vertex-key.json");
  if (vendor === "ollama") flags.push("--add-host=host.docker.internal:host-gateway", "-e", `OLLAMA_HOST=host.docker.internal:${process.env.OMEGA_R2_OLLAMA_PORT ?? "11434"}`);
  return flags;
}

/** The sandbox every run gets: no write outside the mounted project and a tmpfs, no capabilities, a memory cap. */
const HARDENED = ["--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "512m", "-e", "NODE_NO_WARNINGS=1", "-e", "OMEGA_NO_UPDATE_CHECK=1", "-e", "HOME=/tmp"];

const bare = (model: string) => (model.includes(":") && !model.startsWith("ollama") ? model.slice(model.indexOf(":") + 1) : model.replace(/^ollama\//, ""));

beforeAll(() => {
  if (!dockerUp) return;
  work = mkdtempSync(path.join(REPO, ".omega-r2-docker-"));
  if (built) {
    const build = docker(["build", "-t", tag, REPO], 1_800_000);
    expect(build.code, build.err.slice(-1500)).toBe(0);
  }
  writeFileSync(path.join(work, "agent.json"), JSON.stringify({ id: "pong", name: "Pong", instructions: "Answer general-knowledge questions from your own knowledge, in one short sentence. Reply with that sentence only.", model: "must-be-overridden" }));
  writeFileSync(path.join(work, "echo.json"), JSON.stringify({ id: "echo-agent", name: "Echo", instructions: "Echo.", model: "echo" }));
}, 1_900_000);

afterAll(() => {
  for (const name of containers) docker(["rm", "-f", name]);
  if (work !== "") rmSync(work, { recursive: true, force: true });
  if (dockerUp && built) docker(["image", "rm", "-f", tag]);
});

describe.skipIf(!dockerUp)("the Docker image, as a deployment runs it", { timeout: 120_000 }, () => {
  it("runs as the unprivileged node user, owns /app, and ships no source, tests or secrets", () => {
    const user = docker(["run", "--rm", "--entrypoint", "sh", tag, "-c", "id -u; id -un; test -w /app && echo app-writable; ls /app; ls /app/packages/cli"]);
    const [uid, name, writable, ...listing] = user.out.trim().split("\n");
    expect([uid, name, writable]).toEqual(["1000", "node", "app-writable"]);
    expect(listing.join(" ")).not.toMatch(/\.env|\bsrc\b|\.test\.|tsconfig|examples|docs/);
    const root = docker(["run", "--rm", "--user", "0", "--entrypoint", "id", tag, "-u"]);
    expect(root.out.trim(), "the image can be overridden to root, but its default is not root").toBe("0");
  });

  it("refuses to start with no arguments by printing help, and a bad command exits non-zero without a stack trace", () => {
    const help = docker(["run", "--rm", "-e", "NODE_NO_WARNINGS=1", tag]);
    expect(help.code).toBe(0);
    expect(help.out).toMatch(/omega run/);
    const bad = docker(["run", "--rm", "-e", "NODE_NO_WARNINGS=1", tag, "no-such-command"]);
    expect(bad.code).not.toBe(0);
    expect(bad.err + bad.out).not.toMatch(/\n\s+at .*\.js:\d+/);
  });

  it("keeps a durable run's state on the mounted project and nowhere else, on a read-only root", () => {
    const run = docker(["run", "--rm", ...HARDENED, "-v", `${work}:/work`, "-w", "/work", tag, "run", "--spec", "echo.json", "--input", "hello", "--durable"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/^Echo: hello/m);
    expect(readFileSync(path.join(work, ".omega", "runs.json"), "utf8").length).toBeGreaterThan(0);
    rmSync(path.join(work, ".omega"), { recursive: true, force: true });
    const noMount = docker(["run", "--rm", ...HARDENED, tag, "run", "--spec", "/nope.json", "--input", "x"]);
    expect(noMount.code).not.toBe(0);
    expect(noMount.err).toContain("cannot read the agent spec /nope.json");
  });

  it("serves the web console to a loopback publish only, refuses a foreign Origin, and refuses a flag it does not know", async () => {
    const name = `omega-r2-deploy-cli-web-echo-${process.pid}`;
    containers.push(name);
    const start = docker(["run", "-d", "--name", name, ...HARDENED, "-p", "127.0.0.1::8787", tag, "web", "--host", "0.0.0.0", "--allow-remote", "--port", "8787", "--workspace", "/tmp"]);
    expect(start.code, start.err).toBe(0);
    const port = docker(["port", name, "8787/tcp"]).out.trim().split(":").at(-1);
    let status = 0;
    for (let attempt = 0; attempt < 60 && status !== 200; attempt += 1) {
      status = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.status, () => 0);
      if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(status).toBe(200);
    const cookie = await webSession(name, port);
    const post = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}/api/chat`, { method: "POST", headers: { "content-type": "application/json", cookie, ...headers }, body: JSON.stringify({ message: "hello", sessionId: "s" }) });
    const own = await post({});
    expect(own.status).toBe(200);
    expect(((await own.json()) as { reply: string }).reply).toContain("Echo: hello");
    expect((await post({ origin: "https://evil.example" })).status, "a page on another site cannot drive the console").toBe(403);
    docker(["rm", "-f", name]);
    const unknown = docker(["run", "--rm", tag, "web", "--prot", "0"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("omega web: an unrecognised option (argument 1)."); // by its position only
  }, 120_000);

  it("drains queued runs in a container, and two worker containers on one store run each run exactly once", async () => {
    const store = ".omega/runs.sqlite";
    const base = ["--rm", ...HARDENED, "-v", `${work}:/work`, "-w", "/work"];
    for (let n = 1; n <= 6; n += 1) {
      const queued = docker(["run", ...base, tag, "run", "--spec", "echo.json", "--input", `job ${n}`, "--durable", "--queued", "--run-store", store]);
      expect(queued.code, queued.err).toBe(0);
    }
    // Both containers start together and poll the one store; each exits when the queue is empty.
    const runWorker = (id: string) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn("docker", ["run", ...base, "--name", `omega-r2-deploy-cli-worker-${id}-${process.pid}`, tag, "worker", "--run-store", store, "--worker-id", `w-${id}`, "--max-runs", "6", "--poll-ms", "50", "--json"]);
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });
    const workers = await Promise.all([runWorker("a"), runWorker("b")]);
    for (const [index, worker] of workers.entries()) expect(worker.status, `worker ${index}: ${worker.stderr}`).toBe(0);
    const list = docker(["run", ...base, tag, "runs", "list", "--run-store", store, "--json"]);
    const runs = (JSON.parse(list.out) as { runs: { id: string; status: string }[] }).runs;
    expect(runs.map((run) => run.status)).toEqual(Array(6).fill("succeeded"));
    const dispatched = workers.flatMap((worker) => (JSON.parse(worker.stdout) as { worker: { runs: { id: string }[] } }).worker.runs.map((run) => run.id));
    expect(new Set(dispatched).size, "no run was claimed by both workers").toBe(dispatched.length);
    expect(dispatched.length).toBe(6);
    // Which worker took how many runs is a race on one store; what must hold is that nothing ran twice and nothing was lost.
  }, 170_000);

  for (const vendor of matrix) {
    describe.skipIf(!vendor.available)(vendor.title, () => {
      const model = bare(vendor.model);

      it("omega run in the container answers from the model", { timeout: 180_000 }, () => {
        const backend = vendor.vendor;
        const run = docker(["run", "--rm", ...HARDENED, ...vendorFlags(backend, vendor.envKeys), "-v", `${work}:/work:ro`, "-w", "/work", tag, "run", "--spec", "agent.json", "--backend", backend, "--model", model, "--input", QUESTION, ...capFlags(backend)]);
        expect(run.code, `${backend}: ${run.err.slice(0, 400)}`).toBe(0);
        expect(run.out).not.toMatch(/Echo:|Which city is the capital/);
        expect(run.out.toLowerCase()).toContain("paris");
      });

      it("omega web in the container answers a browser turn, and docker stop ends it with exit 0", { timeout: 180_000 }, async () => {
        // A fresh name per attempt, and any earlier container of that name is removed first.
        const name = `omega-r2-deploy-cli-web-${vendor.vendor}-${process.pid}-${Date.now()}`;
        containers.push(name);
        const start = docker(["run", "-d", "--name", name, ...HARDENED, ...vendorFlags(vendor.vendor, vendor.envKeys), "-p", "127.0.0.1::8787", tag, "web", "--host", "0.0.0.0", "--allow-remote", "--port", "8787", "--backend", vendor.vendor, "--model", model, "--workspace", "/tmp", ...capFlags(vendor.vendor)]);
        expect(start.code, start.err).toBe(0);
        const port = docker(["port", name, "8787/tcp"]).out.trim().split(":").at(-1);
        let status = 0;
        for (let attempt = 0; attempt < 60 && status !== 200; attempt += 1) {
          status = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.status, () => 0);
          if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 500));
        }
        expect(status, docker(["logs", name]).err.slice(-500)).toBe(200);
        try {
        const cookie = await webSession(name, port);
        const turn = await fetch(`http://127.0.0.1:${port}/api/chat`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ message: QUESTION, sessionId: "docker" }), signal: AbortSignal.timeout(150_000) });
        const body = await turn.text();
        expect(turn.status, `${vendor.vendor}: ${body.slice(0, 300)}`).toBe(200);
        const reply = (JSON.parse(body) as { reply: string }).reply;
        expect(reply).not.toMatch(/Echo:|Which city is the capital/);
        expect(reply.toLowerCase()).toContain("paris");
        const stopped = Date.now();
        expect(docker(["stop", name]).code).toBe(0);
        expect((Date.now() - stopped) / 1000, "SIGTERM ended it before docker's 10 s timeout").toBeLessThan(9);
        expect(docker(["inspect", "-f", "{{.State.ExitCode}}", name]).out.trim()).toBe("0");
        } finally {
          docker(["rm", "-f", name]);
        }
      });
    });
  }
});
