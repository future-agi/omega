// VM-only acceptance: real startStudioDev -> authenticated POST -> its real deployCommand callback
// -> Docker -> served health. No mocks, alternate deploy adapter, provider calls or second deploy.
// Run only in the isolated Linux live-control VM, after its source-bound runtime build/control.
// OMEGA_LIVE_DOCKER=1 pnpm --filter @omega/cli exec vitest run src/dev/dev-deploy.live.test.ts --reporter=verbose
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { spawnDocker, localDockerStatus, teardownLocalDocker, DEFAULT_RESOURCE_PREFIX, LABELS,
  localNames, readLocalRecord, type DockerRunner } from "@omega/agent-server";
import { parseStudioDevArgs } from "./dev-command.js";
import { startStudioDev, type StudioDevHandle } from "./dev-start.js";

interface StudioDeploySnapshot {
  readonly attempt: number;
  readonly attemptId?: string;
  readonly version: number;
  readonly state: "idle" | "running" | "succeeded" | "failed";
  readonly logs: readonly string[];
  readonly url: string | null;
}

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../../agent-server/fixtures/serve-fixture", import.meta.url));
const PHASES = ["Bundling project", "Building image", "Starting deployment", "Checking health"] as const;
const PHASE_NAMES = ["bundling", "building", "starting", "health"] as const;

// Only test-owned diagnostics reach Vitest, including failures: never response bodies, tokens,
// Docker stdout/stderr, worker exceptions or CLI diagnostic text (assertion diffs included).
class LiveFailure extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new LiveFailure(message);
}
function fixtureEntryDiagnostics(entries: StudioDevHandle["worker"]["project"]["entries"]): string {
  // Inspect only the parent's projection. Output is bounded to three fixed slots and numeric counts;
  // never serialize worker objects, arbitrary IDs, body contents, messages, hints, paths or stacks.
  const allowedCodes = [
    "invalid_entry", "module_not_found", "missing_dependency", "module_failed", "export_not_found",
    "unsupported_kind", "kind_mismatch", "invalid_graph", "env_conflict", "env_unreadable"
  ] as const;
  return JSON.stringify({
    entryCount: entries.length,
    expectedEntryCount: 3,
    loadErrorCount: entries.filter((entry) => entry.loadError !== undefined).length,
    missingBodyCount: entries.filter((entry) => entry.body === undefined).length,
    slots: (["greet", "env-probe", "wait"] as const).map((expectedId, index) => {
      const entry = entries[index];
      const code = entry?.loadError?.code;
      return {
        index, expectedId,
        present: entry !== undefined,
        idMatchesExpected: entry?.id === expectedId,
        hasLoadError: entry?.loadError !== undefined,
        hasBody: entry?.body !== undefined,
        loadErrorCode: entry?.loadError === undefined ? "none"
          : allowedCodes.find((allowed) => allowed === code) ?? "withheld"
      };
    })
  });
}
function loopback(value: unknown): URL {
  check(typeof value === "string" && /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]+\/?$/.test(value), "URL must be bare HTTP loopback");
  const url = new URL(value);
  check(url.username === "" && url.password === "" && url.search === "" && url.hash === "", "URL must not carry authentication");
  check(Number(url.port) > 0 && ![4191, 4192].includes(Number(url.port)), "URL must use this test's allocated port");
  return url;
}
function snapshot(value: unknown, key: string, root: string): StudioDeploySnapshot {
  check(value !== null && typeof value === "object" && !Array.isArray(value), "Deployment snapshot must be an object");
  const body = value as StudioDeploySnapshot;
  const expectedKeys = body.attempt === 0 ? "attempt,logs,state,url,version" : "attempt,attemptId,logs,state,url,version";
  check(Object.keys(body).sort().join(",") === expectedKeys, "Deployment snapshot contains unexpected fields");
  check(body.attempt === 0 || (typeof body.attemptId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(body.attemptId)), "Invalid deployment attempt identifier");
  check(["idle", "running", "succeeded", "failed"].includes(body.state), "Unknown deployment state");
  check(Number.isSafeInteger(body.attempt) && body.attempt >= 0 && Number.isSafeInteger(body.version) && body.version >= 0, "Invalid deployment counters");
  check(Array.isArray(body.logs) && body.logs.length <= 200 && body.logs.every((line) => PHASES.some((phase) => phase === line)), "Deployment logs must contain curated phases only");
  check(body.url === null || typeof body.url === "string", "Invalid deployment URL field");
  const text = JSON.stringify(body);
  check(!text.includes(key) && !text.includes(root) && !/studio\.key|token[-_. ]?file|Bearer |stack|stderr|stdout/i.test(text), "Deployment response exposed private diagnostics");
  if (body.url !== null) loopback(body.url);
  return body;
}

if (!LIVE) console.info("[studio-one-click.live] result=SKIPPED requires=OMEGA_LIVE_DOCKER=1");

describe.skipIf(!LIVE)("Studio one-click live acceptance (isolated Docker VM only)", () => {
  it("uses real startStudioDev POST -> same CLI -> Docker health/URL, then removes its own deployment", async () => {
    // Opt-in is not a Docker-availability skip. A selected test with a bad environment fails.
    check(process.platform === "linux", "Live one-click acceptance is Linux VM-only, never the Mac");
    check(!process.env.DOCKER_HOST || process.env.DOCKER_HOST === "unix:///var/run/docker.sock", "Only the VM's local Docker socket is allowed");
    check(!process.env.DOCKER_CONTEXT || process.env.DOCKER_CONTEXT === "default", "Only the VM's default Docker context is allowed");
    check(!process.env.OMEGA_DOCKER_BIN || process.env.OMEGA_DOCKER_BIN === "docker", "A real Docker binary is required");
    const rawDocker = spawnDocker("docker");
    let cleanupDeadline: number | undefined;
    const docker: DockerRunner = async (args, options) => {
      const remaining = cleanupDeadline === undefined ? 20_000 : Math.min(20_000, cleanupDeadline - Date.now());
      check(remaining > 0, "Scoped Docker cleanup deadline exceeded");
      try { return await rawDocker(args, { ...options, timeoutMs: remaining }); }
      catch { throw new LiveFailure("Docker invocation failed; raw output withheld"); }
    };
    const query = async (args: readonly string[]): Promise<string> => {
      const result = await docker(args);
      check(result.code === 0, "Docker query failed; raw output withheld");
      return result.stdout.trim();
    };
    check(await query(["context", "show"]) === "default", "Docker must use the default VM context");
    check(await query(["info", "--format", "{{.OSType}}"] ) === "linux", "A working Linux Docker engine is required");
    let head: string;
    try { head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] }).trim(); }
    catch { throw new LiveFailure("Cannot bind the live test to source HEAD"); }
    check(/^[0-9a-f]{40}$/.test(head), "Invalid source HEAD");
    console.info(`[studio-one-click.live] sourceHEAD=${head}`);

    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "omega-studio-one-click-")));
    const root = path.join(directory, "project");
    // One stable suffix for every resource; the production CLI chooses its default prefix.
    const name = `studio-one-click-${path.basename(directory).split("-").at(-1)!.toLowerCase()}`;
    const prefix = DEFAULT_RESOURCE_PREFIX;
    const names = localNames(prefix, name);
    const filters = ["--filter", `label=${LABELS.prefix}=${prefix}`, "--filter", `label=${LABELS.name}=${name}`];
    const owned = async (kind: "container" | "image" | "volume") => query([
      kind, "ls", ...(kind === "volume" ? [] : ["--all"]), ...filters,
      "--format", kind === "volume" ? "{{.Name}}" : kind === "container" ? "{{.Names}}" : "{{.ID}}"
    ]);
    const savedNodeOptions = process.env.NODE_OPTIONS;
    const savedTracing = process.env.OMEGA_FI_TRACING;
    const failures: string[] = [];
    let stage = "fixture";
    let handle: StudioDevHandle | undefined;
    let projectReady = false;
    let namespaceEmpty = false;
    let postMayHaveStarted = false;
    let settled = false;
    let readDeployment: (() => Promise<StudioDeploySnapshot>) | undefined;
    // Leave three minutes of the case budget for closing Studio and bounded, exact-name cleanup.
    const deployDeadline = Date.now() + 12 * 60_000;
    try {
      await cp(FIXTURE, root, { recursive: true });
      // The OS-temp fixture needs the same built core used by the real worker, not a registry copy.
      // One canonical slot link satisfies workspace-core admission; node_modules is not bundled.
      const coreRoot = await realpath(path.join(REPO, "packages/core"));
      await writeFile(path.join(root, "package.json"), `${JSON.stringify({
        private: true, type: "module", dependencies: { "@omega/core": "0.0.1" }
      }, null, 2)}\n`);
      const coreSlot = path.join(root, "node_modules", "@omega", "core");
      await mkdir(path.dirname(coreSlot), { recursive: true });
      await symlink(coreRoot, coreSlot, "dir");
      const manifestPath = path.join(root, "omega.studio.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
      await writeFile(manifestPath, `${JSON.stringify({ ...manifest, name }, null, 2)}\n`);
      projectReady = true;
      check(await owned("container") === "" && await owned("volume") === "" && await owned("image") === "", "Unique deployment namespace was not empty");
      namespaceEmpty = true;
      check(readLocalRecord(root, name) === undefined, "Fresh fixture unexpectedly has a deployment record");

      // Same exact test-owned preload accommodation as dev-command.test.ts / dev-getting-in.test.ts.
      // Retain the in-process guard and every other startup option; restore both variables in finally.
      // This does not relax product startup policy or allow arbitrary preloads.
      check(signInGuardInstalled(), "Expected the existing keyless test sign-in guard");
      const guard: string = signInGuardNodeOption();
      if (savedNodeOptions === guard) delete process.env.NODE_OPTIONS;
      else if (savedNodeOptions?.endsWith(` ${guard}`)) process.env.NODE_OPTIONS = savedNodeOptions.slice(0, -guard.length - 1);
      else throw new LiveFailure("Expected the exact test-owned sign-in guard preload suffix");
      process.env.OMEGA_FI_TRACING = "off";
      stage = "real-startup";
      const args = parseStudioDevArgs([
        "--project", root, "--host", "127.0.0.1", "--port", "0", "--no-open", "--reload", "off", "--content-lane", "off"
      ], root, {});
      check(args.workflowPath === undefined && args.tokenFile === undefined && !("operatorObservation" in args), "Startup must use only the fixed fixture project");
      handle = await startStudioDev(args, { print: () => undefined });
      check(handle.root === root && handle.key.origin === "new", "Studio must start with its own new project key");
      check(
        handle.worker.project.entries.length === 3 && handle.worker.project.entries.every((entry) => entry.loadError === undefined && entry.body !== undefined),
        `Real Studio worker must load all fixture entries; fixtureEntries=${fixtureEntryDiagnostics(handle.worker.project.entries)}`
      );
      const studio = loopback(handle.server.url);
      const key = handle.key.key; // Never read a token file or print the handle/key.
      const endpoint = new URL("/studio/v1/deploy", studio);
      const request = (method: "GET" | "POST", token = key) => fetch(endpoint, {
        method, headers: { authorization: `Bearer ${token}`, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
        ...(method === "POST" ? { body: "{}" } : {}), redirect: "error", signal: AbortSignal.timeout(5_000)
      });
      readDeployment = async () => {
        const response = await request("GET");
        check(response.status === 200, "Authenticated deployment GET must succeed");
        return snapshot(await response.json(), key, root);
      };
      const wrong = await request("POST", "one-click-invalid-test-token");
      check(wrong.status === 401, "Wrong-token deployment POST must return 401");
      await wrong.body?.cancel();
      const idle = await readDeployment();
      check(idle.state === "idle" && idle.attempt === 0 && idle.version === 0 && idle.logs.length === 0 && idle.url === null, "New Studio deployment slot must be idle");
      stage = "post-and-poll";
      postMayHaveStarted = true; // Even a lost HTTP response must join the actual deployment before cleanup.
      const accepted = await request("POST");
      check(accepted.status === 202, "Empty authenticated POST must be accepted");
      let current = snapshot(await accepted.json(), key, root);
      check(current.state === "running" && current.attempt === 1, "POST must start exactly one deployment attempt");
      let version = current.version;
      const reported = new Set<string>();
      while (current.state === "running" && Date.now() < deployDeadline) {
        await delay(500);
        current = await readDeployment();
        check(current.attempt === 1 && current.version >= version, "Deployment attempt/version changed unexpectedly");
        version = current.version;
        for (let i = 0; i < PHASES.length; i++) {
          if (current.logs.includes(PHASES[i]!) && !reported.has(PHASES[i]!)) {
            reported.add(PHASES[i]!);
            console.info(`[studio-one-click.live] phase=${PHASE_NAMES[i]}`);
          }
        }
      }
      settled = current.state === "succeeded" || current.state === "failed";
      check(settled, "Deployment did not reach a terminal state within twelve minutes");
      check(current.state === "succeeded", "The real CLI deployment failed (not a skip)");
      check(PHASES.every((phase) => current.logs.includes(phase)), "Deployment must report bundling/building/starting/health");
      const deployment = loopback(current.url);
      stage = "real-health";
      const healthResponse = await fetch(new URL("/health", deployment), { redirect: "error", signal: AbortSignal.timeout(5_000) });
      check(healthResponse.status === 200, "Returned deployment URL must answer HTTP 200 health");
      const health = await healthResponse.json() as { status?: unknown; worker?: unknown; deployment?: { name?: unknown; revision?: unknown } };
      check(health.status === "ok" && health.worker === "ready" && health.deployment?.name === name && health.deployment.revision === 1, "Health must identify this project's ready first revision");
      const status = await localDockerStatus({ projectRoot: root, name, docker });
      check(status !== undefined && status.state === "running" && status.url === deployment.origin && status.record.name === name && status.record.current === 1 && status.container === names.container(1), "Docker status must match the deployment created by Studio");
      check(await owned("container") === names.container(1) && await owned("volume") === names.volume, "Only this attempt's container and volume must exist");
    } catch (error) {
      failures.push(error instanceof LiveFailure ? error.message : `One-click live failed during ${stage}; raw diagnostics withheld`);
    } finally {
      // Studio close does NOT cancel a CLI deploy. Join it while the endpoint still exists, even if an
      // earlier assertion failed. A stuck CLI remains an explicit failed/unchecked cleanup condition;
      // the isolated VM supervisor must dispose that VM, never prune a shared daemon.
      if (postMayHaveStarted && !settled && readDeployment !== undefined) {
        try {
          while (Date.now() < deployDeadline) {
            const current = await readDeployment();
            if (current.state !== "running") { settled = true; break; }
            await delay(500);
          }
          check(settled, "CLI is still in flight; scoped teardown may race it and VM disposal is required");
        } catch { failures.push("Could not confirm deployment settled before cleanup; VM disposal is required"); }
      }
      if (handle !== undefined) {
        try { await handle.close(); await handle.wait; }
        catch { failures.push("Real Studio worker/server close failed"); }
      }
      cleanupDeadline = Date.now() + 90_000;
      if (projectReady && namespaceEmpty) {
        try {
          const report = await teardownLocalDocker({ projectRoot: root, name, prefix, docker });
          check(!report.keptData, "Scoped teardown unexpectedly retained data");
          check(await owned("container") === "" && await owned("volume") === "" && await owned("image") === "", "Scoped teardown left deployment resources");
          check(readLocalRecord(root, name) === undefined, "Scoped teardown left a deployment record");
        } catch { failures.push("Exact-project Docker teardown or absence verification failed"); }
      }
      if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = savedNodeOptions;
      if (savedTracing === undefined) delete process.env.OMEGA_FI_TRACING; else process.env.OMEGA_FI_TRACING = savedTracing;
      try { await rm(directory, { recursive: true, force: true }); }
      catch { failures.push("Could not remove the test-owned temporary directory"); }
    }
    console.info(`[studio-one-click.live] result=${failures.length === 0 ? "PASSED" : "FAILED"}`);
    check(failures.length === 0, failures.join("; "));
  }, 15 * 60_000);
});
