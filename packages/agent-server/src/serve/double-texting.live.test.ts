// Double-texting and `omega serve`'s self-description in a real container (run with OMEGA_LIVE_DOCKER=1; DOCKER_HOST
// or DOCKER_CONTEXT pick the daemon). The BUILT CLI deploys a copy of the serve-runtime fixture with
// `omega deploy --local-docker --no-studio` on a runtime image built from this workspace under its own tag, then:
// /studio/v1/info names omega serve and the revision; the served OpenAPI document never says "omega dev" and has
// every operation; /docs answers 200 without a token although the Studio page is off; and two clients start a run
// on one idle thread at the same instant, and then with the second sent while the first run's step executes,
// OMEGA_DOUBLE_TEXTING_TRIALS times per strategy and mode (default 100), with the worker's own count of
// executions at once. Writes a receipt (OMEGA_DOUBLE_TEXTING_RECEIPT) and a journey timer
// J6.double_texting (OMEGA_JOURNEY_RECEIPTS), then tears the deployment and the runtime tag down and checks that
// nothing labelled for it is left.
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, loadavg } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countStudioOperations, STUDIO_OPERATIONS, studioMountedOperations } from "@omega/studio-protocol";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectedFinishedHolds, runDoubleTextingTrials, type StrategyReport } from "../../e2e/double-texting-trials.js";
import { spawnDocker } from "../deploy/docker-runner.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-runtime", import.meta.url));
const CLI = fileURLToPath(new URL("../../../cli/dist/index.js", import.meta.url));
const TRIALS = Number(process.env.OMEGA_DOUBLE_TEXTING_TRIALS ?? "100");
const PREFIX = "dssm";
const NAME = "serve-runtime-live";
const RUNTIME = "omega-serve-runtime:ds-serve-merge-live";
const docker = spawnDocker();
let root: string;
let deployed: { url: string; revision: number; tokenFile: string; container: string; image: string; runtimeBuilt: boolean; studioUrl: string | null };
let token: string;
let deployMs: number;

function omega(args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function labelled(): Promise<string[]> {
  const found: string[] = [];
  for (const kind of [["container", "ls", "--all"], ["image", "ls", "--all"], ["volume", "ls"]]) {
    const format = kind[0] === "volume" ? "{{.Name}}" : kind[0] === "container" ? "{{.Names}}" : "{{.Repository}}:{{.Tag}}";
    const result = await docker([...kind, "--filter", `label=org.omega.deploy.prefix=${PREFIX}`, "--format", format]);
    found.push(...result.stdout.split("\n").filter((line) => line.trim() !== ""));
  }
  return found;
}

describe.skipIf(!LIVE)("omega serve in a real container: self-description and double-texting", () => {
  beforeAll(async () => {
    root = path.join(await mkdtemp(path.join(process.env.OMEGA_LIVE_TMP ?? tmpdir(), "omega-live-dt-")), "project");
    await cp(FIXTURE, root, { recursive: true });
    const started = performance.now();
    const result = await omega([
      "deploy", "--local-docker", "--project", root, "--name", NAME, "--prefix", PREFIX, "--no-studio",
      "--runtime-image", RUNTIME, "--rebuild-runtime", "--env", "SERVE_DOUBLE_TEXTING_HOLD_MS=150", "--timeout", "300", "--json"
    ]);
    deployMs = Math.round(performance.now() - started);
    if (result.code !== 0) throw new Error(`omega deploy failed (${result.code}): ${result.stderr}\n${result.stdout}`);
    deployed = JSON.parse(result.stdout) as typeof deployed;
    token = (await readFile(deployed.tokenFile, "utf8")).trim();
  }, 900_000);

  afterAll(async () => {
    if (root === undefined) return;
    await omega(["deploy", "teardown", "--local-docker", "--project", root, "--name", NAME, "--prefix", PREFIX, "--yes", "--json"]);
    await docker(["image", "rm", RUNTIME]).catch(() => undefined);
    await rm(path.dirname(root), { recursive: true, force: true });
  }, 300_000);

  it("/studio/v1/info says omega serve with the deployment and revision; /docs and the OpenAPI document answer without a token", async () => {
    const info = await new StudioClient({ baseUrl: deployed.url, token }).info();
    expect(info.server.name).toBe("omega serve");
    expect(info.deployment).toEqual({ name: NAME, revision: deployed.revision });
    expect(deployed.studioUrl).toBeNull();
    const document = await fetch(`${deployed.url}/studio/v1/openapi.json`);
    expect(document.status).toBe(200);
    const text = await document.text();
    expect(text).not.toMatch(/omega dev/i);
    expect(countStudioOperations(JSON.parse(text) as Record<string, unknown>)).toBe(STUDIO_OPERATIONS.length + studioMountedOperations().length);
    const docs = await fetch(`${deployed.url}/docs`);
    expect(docs.status).toBe(200);
    expect(await docs.text()).not.toMatch(/omega dev/i);
    expect((await fetch(`${deployed.url}/`)).status).toBe(401);
    expect((await fetch(`${deployed.url}/`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
  });

  it(`${TRIALS} trials per strategy: reject 409 every time, enqueue strictly sequential, interrupt keeps, rollback tombstones; zero overlaps`, async () => {
    const load = loadavg()[0];
    const started = performance.now();
    const together = await runDoubleTextingTrials({ baseUrl: deployed.url, token }, TRIALS, undefined, "together");
    const busy = await runDoubleTextingTrials({ baseUrl: deployed.url, token }, TRIALS, undefined, "busy");
    const reports = [...together, ...busy];
    const totalMs = Math.round(performance.now() - started);
    const receipt = {
      test: "W1-OSS-SERVE-MERGE double-texting in a real container",
      at: new Date().toISOString(), host: "Mac, Colima default (docker context from DOCKER_HOST/DOCKER_CONTEXT)", loadAverage1m: load,
      deploy: { command: "omega deploy --local-docker --no-studio (built CLI)", ms: deployMs, revision: deployed.revision, image: deployed.image, runtime: RUNTIME, runtimeBuilt: deployed.runtimeBuilt },
      model: "none (the hold tool; deterministic)", trialsPerStrategy: TRIALS, totalMs, strategies: reports
    };
    const out = process.env.OMEGA_DOUBLE_TEXTING_RECEIPT;
    if (out !== undefined) { await mkdir(path.dirname(out), { recursive: true }); await writeFile(out, `${JSON.stringify(receipt, null, 2)}\n`); }
    const journeys = process.env.OMEGA_JOURNEY_RECEIPTS;
    if (journeys !== undefined) {
      const enqueue = busy.find((report) => report.strategy === "enqueue")!;
      await mkdir(journeys, { recursive: true });
      await writeFile(path.join(journeys, `J6.double_texting-W1-OSS-SERVE-MERGE-${new Date().toISOString().replace(/[:.]/g, "").slice(0, 15)}Z.json`), `${JSON.stringify({
        journey: "J6", step: "J6.double_texting",
        commands: ["omega deploy --local-docker", "POST /studio/v1/threads", "POST /studio/v1/threads/{id}/runs (two clients, multitaskStrategy)"],
        clicks: 0, ms: enqueue.trialMs.p50,
        parts: { deploy: deployMs, ...Object.fromEntries(reports.map((report) => [`${report.mode}.${report.strategy}TrialP50`, report.trialMs.p50])) },
        browser: null, tenant: null, blockedBy: null,
        outcome: Object.fromEntries(reports.map((report) => [`${report.mode}.${report.strategy}`, `${report.passed}/${report.trials}, max concurrent ${report.worker.maxConcurrent}`])),
        host: "Mac, Colima default",
        note: "ms is the p50 of one busy enqueue trial: a second message sent while the first run executes, both runs finish one after the other (hold step 150 ms each)"
      }, null, 2)}\n`);
    }
    for (const report of reports) expectClean(report);
    for (const report of busy.filter((item) => item.strategy === "interrupt" || item.strategy === "rollback")) {
      expect(report.worker.aborted, `busy ${report.strategy}: the first run's step was cut`).toBeGreaterThan(0);
      expect(report.worker.started, report.strategy).toBe(report.worker.finished + report.worker.aborted);
    }
  }, 3_000_000);

  it("teardown leaves nothing labelled for the deployment", async () => {
    const result = await omega(["deploy", "teardown", "--local-docker", "--project", root, "--name", NAME, "--prefix", PREFIX, "--yes", "--json"]);
    expect(result.code).toBe(0);
    expect(await labelled()).toEqual([]);
  }, 300_000);
});

function expectClean(report: StrategyReport): void {
  const label = `${report.mode} ${report.strategy}`;
  expect(report.failures, label).toEqual([]);
  expect(report.passed, label).toBe(report.trials);
  expect(report.worker.maxConcurrent, `${label}: holds executing at once`).toBe(1);
  expect(report.worker.finished, label).toBe(expectedFinishedHolds(report));
}
