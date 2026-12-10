// Explicit-manifest local Docker acceptance. This is caller-mediated replay, not native SDK state.
// Run only on a prepared Docker VM; this script builds neither the CLI nor the public SDK.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const FIXTURE_HASH = "127c434df5660cbcba4cfc4634b47202f099ee7c5a8d2a74280c43cb79c8898a";
const ENTRY = {
  checkout: "node_modules/@omega/studio-adapter-bridge/dist/node_runtime/runtime.mjs",
  package: "node_runtime/runtime.mjs"
};
const interrupted = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => interrupted.abort());
const requireCheck = (condition) => { if (!condition) throw new Error("Acceptance condition was not satisfied."); };
const within = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const digest = async (file) => createHash("sha256").update(await readFile(file)).digest("hex");

function argumentsOf(argv) {
  const options = { "--server-root": process.cwd(), "--mode": "checkout" };
  const seen = new Set();
  for (let at = 0; at < argv.length; at += 2) {
    const key = argv[at], value = argv[at + 1];
    requireCheck(["--out", "--server-root", "--mode"].includes(key) && !seen.has(key));
    requireCheck(typeof value === "string" && value !== "" && !value.startsWith("--"));
    seen.add(key);
    options[key] = value;
  }
  requireCheck(typeof options["--out"] === "string" && path.isAbsolute(options["--out"]));
  requireCheck(path.isAbsolute(options["--server-root"]) && options["--mode"] === "checkout");
  return options;
}

// Only a small, explicit environment is forwarded. HOME, Docker config and temporary files are fresh;
// there is no host credential lookup, provider environment, NODE_OPTIONS or remote Docker endpoint.
async function environmentAt(directory) {
  for (const name of ["home", "tmp", "config", "cache", "docker"]) await mkdir(path.join(directory, name), { recursive: true, mode: 0o700 });
  return {
    PATH: process.env.PATH ?? `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: path.join(directory, "home"), TMPDIR: path.join(directory, "tmp"),
    XDG_CONFIG_HOME: path.join(directory, "config"), XDG_CACHE_HOME: path.join(directory, "cache"),
    DOCKER_CONFIG: path.join(directory, "docker"), DOCKER_HOST: "unix:///var/run/docker.sock",
    CI: "1", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off"
  };
}

function successful(result) {
  return result.code === 0 && result.signal === null && !result.spawnError && !result.ioError && !result.timedOut && !result.overflow && !result.cancelled;
}

function missingImage(result) {
  return Number.isInteger(result.code) && result.code !== 0 && result.signal === null && !result.spawnError
    && !result.ioError && !result.timedOut && !result.overflow && !result.cancelled && /no such (image|object)/i.test(result.stderr);
}

// Never print subprocess output. Deploy stdout contains a credential path; stderr can contain user code.
async function command(program, args, context, operation, timeoutMs = 60_000, cleanup = false) {
  const started = performance.now();
  const result = await new Promise((resolve) => {
    let stdout = "", stderr = "", bytes = 0;
    let spawnError = false, ioError = false, timedOut = false, overflow = false, cancelled = false;
    let escalation;
    const child = spawn(program, args, { cwd: context.project, env: context.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const terminate = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* The process may already have exited. */ }
      escalation ??= setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ } }, 2_000);
    };
    const cancel = () => { cancelled = true; terminate(); };
    if (!cleanup) {
      interrupted.signal.addEventListener("abort", cancel, { once: true });
      if (interrupted.signal.aborted) cancel();
    }
    const timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) { overflow = true; terminate(); return; }
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-64_000); });
    child.stdin.on("error", (error) => { if (error.code !== "EPIPE") { ioError = true; terminate(); } });
    child.stdout.on("error", () => { ioError = true; terminate(); });
    child.stderr.on("error", () => { ioError = true; terminate(); });
    child.on("error", () => { spawnError = true; });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(escalation);
      interrupted.signal.removeEventListener("abort", cancel);
      resolve({ code, signal, stdout, stderr, spawnError, ioError, timedOut, overflow, cancelled, ms: performance.now() - started });
    });
    child.stdin.end();
  });
  const { stdout, stderr, ...metadata } = result;
  context.report.commands.push({ operation, ...metadata });
  return result;
}

async function checked(program, args, context, operation, timeoutMs, cleanup = false) {
  const result = await command(program, args, context, operation, timeoutMs, cleanup);
  requireCheck(successful(result));
  return result.stdout;
}

async function reservePort(used) {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  requireCheck(address !== null && typeof address === "object");
  // Keep the listener until the mode is ready to deploy; no requested mode may reuse a prior mode's port.
  if (used.has(address.port)) { await new Promise((resolve) => server.close(resolve)); return reservePort(used); }
  used.add(address.port);
  return { port: address.port, release: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

function imageProbe(entry) {
  // This executes inside the owned image, with its default USER and no network. Importing the registry
  // is intentional; importing runtime.mjs would start a server and is not used as a build smoke test.
  return `
    import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { dirname, join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const demand = (ok) => { if (!ok) throw new Error('Image probe failed'); };
    const entry = ${JSON.stringify(`/srv/omega/${entry}`)};
    const version = /^(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(process.versions.node);
    demand(version && (+version[1] > 22 || (+version[1] === 22 && +version[2] >= 18)));
    demand(process.getuid() !== 0);
    const launcher = '/usr/local/bin/omega-bridge-node';
    const registries = ['registry.mjs', 'registry.js', 'registry/index.mjs', 'registry/index.js']
      .map(name => join(dirname(entry), name)).filter(existsSync);
    demand(registries.length > 0);
    for (const file of [entry, launcher, ...registries]) {
      const info = statSync(file);
      demand(info.isFile() && info.uid === 0 && (info.mode & 0o022) === 0);
      accessSync(file, constants.R_OK);
      let writable = true;
      try { accessSync(file, constants.W_OK); } catch { writable = false; }
      demand(!writable);
    }
    accessSync(launcher, constants.X_OK);
    demand(readFileSync(launcher, 'utf8').includes('exec node ' + entry + ' "$@"'));
    for (const registry of registries) await import(pathToFileURL(registry).href);
    const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
    console.log(JSON.stringify({ ok: true, nodeVersion: process.versions.node, nonRoot: true,
      registryImports: registries.length, rootOwnedReadOnly: true, executableLauncher: true,
      sourceHashes: { runtime: digest(entry), launcher: digest(launcher), registries: registries.map(digest) } }));
  `;
}

async function inspectRuntime(context) {
  const inspected = JSON.parse(await checked("docker", ["image", "inspect", context.runtimeImage], context, "inspect-runtime"));
  requireCheck(Array.isArray(inspected) && inspected.length === 1);
  const image = inspected[0];
  requireCheck(image.Config?.Labels?.["org.omega.runtime.source"] === context.mode);
  requireCheck(image.Config?.Labels?.["org.omega.runtime.contract"] === "7");
  requireCheck(image.Config?.User === "node" && /^sha256:[a-f0-9]{64}$/.test(image.Id));
  const observed = JSON.parse(await checked("docker", ["run", "--rm", "--name", context.probeName,
    "--network", "none", "--read-only", "--entrypoint", "node", context.runtimeImage,
    "--input-type=module", "-e", imageProbe(ENTRY[context.mode])], context, "probe-runtime", 60_000));
  requireCheck(observed.ok === true && observed.nonRoot === true && observed.rootOwnedReadOnly === true
    && observed.executableLauncher === true && Number.isInteger(observed.registryImports) && observed.registryImports > 0);
  requireCheck(/^\d+\.\d+\.\d+$/.test(observed.nodeVersion));
  const hashes = observed.sourceHashes;
  requireCheck(hashes && Array.isArray(hashes.registries) && hashes.registries.length === observed.registryImports
    && [hashes.runtime, hashes.launcher, ...hashes.registries].every((value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)));
  requireCheck(hashes.runtime === context.runtimeHashes.runtime && hashes.registries.includes(context.runtimeHashes.registry));
  context.report.image = { ok: true, source: context.mode, contract: 7, id: image.Id,
    nodeVersion: observed.nodeVersion, registryImports: observed.registryImports, defaultUser: "node",
    sourceHashes: { runtime: hashes.runtime, launcher: hashes.launcher, registries: hashes.registries },
    registryImportedWithoutNetwork: true, rootOwnedReadOnly: true, executableLauncher: true };
}

async function credentialFor(details, project) {
  requireCheck(typeof details.tokenFile === "string" && path.isAbsolute(details.tokenFile));
  const projectRoot = await realpath(project), candidate = await realpath(details.tokenFile);
  requireCheck(within(projectRoot, candidate));
  const info = await stat(candidate);
  requireCheck(info.isFile() && info.size > 0 && info.size <= 4096);
  // This is the only credential read: the freshly generated credential inside this newly created project.
  // It is used in memory as a bearer header, never a URL, argument, report field or copied artifact.
  const token = (await readFile(candidate, "utf8")).trim();
  requireCheck(/^[\x21-\x7e]+$/.test(token) && !token.startsWith("sha256:"));
  return token;
}

async function clientChecks(context, details, connect) {
  requireCheck(details.url === `http://127.0.0.1:${context.port}`);
  requireCheck(details.runtimeBuilt === true && details.runtimeImage === context.runtimeImage);
  requireCheck(Array.isArray(details.entries) && details.entries.length > 0
    && details.entries.every((entry) => entry.status === "ready" && entry.error == null));
  let token = await credentialFor(details, context.project);
  let bearerRequests = 0, postRequests = 0;
  try {
    const endpoint = details.url;
    const boundedFetch = async (input, init = {}) => {
      const target = new URL(String(input));
      requireCheck(target.origin === endpoint && target.pathname.startsWith("/studio/v1/")
        && !target.username && !target.password && !target.hash);
      requireCheck(new Headers(init.headers).get("authorization") === `Bearer ${token}`);
      bearerRequests += 1;
      if (init.method === "POST") postRequests += 1;
      return fetch(input, { ...init, redirect: "manual", credentials: "omit",
        signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(90_000), ...(init.signal ? [init.signal] : [])]) });
    };
    const client = connect(endpoint, { token, fetch: boundedFetch });
    const c1Started = performance.now();
    const health = await fetch(`${endpoint}/health`, { redirect: "manual", credentials: "omit",
      signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(10_000)]) });
    const healthStatus = health.status;
    await health.body?.cancel();
    requireCheck(healthStatus === 200);
    const list = await client.entries();
    requireCheck(Array.isArray(list.entries) && list.entries.length > 0
      && list.entries.every((entry) => typeof entry.id === "string" && entry.id !== "" && entry.status === "ready" && entry.loadError == null));
    context.report.checks.push({ id: "C1", ok: true, entryCount: list.entries.length, allReady: true,
      independentHealthStatus: healthStatus, ms: performance.now() - c1Started });

    const c2Started = performance.now(), entryId = list.entries[0].id;
    const firstMarker = `first-${randomUUID()}`, secondMarker = `second-${randomUUID()}`, freshMarker = `fresh-${randomUUID()}`;
    const thread = await client.threads.create({ entryId });
    requireCheck(typeof thread.id === "string" && thread.id !== "");
    const turn = async (threadId, marker, expected) => {
      // Each POST happens once. Unknown dispatch/body failures terminate this mode; there is no retry.
      const run = await client.runs.wait({ entry: entryId, input: { marker } }, { threadId, signal: interrupted.signal });
      requireCheck(typeof run.id === "string" && run.id !== "" && run.threadId === threadId);
      requireCheck(run.status === "succeeded" && run.error == null);
      requireCheck(Array.isArray(run.output?.markers) && JSON.stringify(run.output.markers) === JSON.stringify(expected));
      return run.id;
    };
    const firstRun = await turn(thread.id, firstMarker, [firstMarker]);
    const secondRun = await turn(thread.id, secondMarker, [firstMarker, secondMarker]);
    requireCheck(firstRun !== secondRun && (await client.threads.get(thread.id)).id === thread.id);
    const fresh = await client.threads.create({ entryId });
    requireCheck(typeof fresh.id === "string" && fresh.id !== "" && fresh.id !== thread.id);
    const freshRun = await turn(fresh.id, freshMarker, [freshMarker]);
    requireCheck(freshRun !== firstRun && freshRun !== secondRun && postRequests === 5);
    context.report.checks.push({ id: "C2", ok: true, tier: "caller-mediated-replay", successfulTurns: 2,
      sameStudioThread: true, markerPreserved: true, freshThreadNegativeControl: true,
      freshThreadSuccessfulTurns: 1, ms: performance.now() - c2Started });
    context.report.transport = { bearerRequests, postRequests, postRetries: 0, bearerHeaderOnly: true };
  } finally {
    token = undefined;
  }
}

async function cleanupOwned(context) {
  let ok = true;
  // CLI teardown is recorded even if deployment failed. A failed CLI teardown cannot become a pass
  // merely because the resource-specific cleanup below succeeded.
  try {
    await checked(process.execPath, [context.cli, "deploy", "teardown", "--project", context.project,
      "--local-docker", "--name", context.name, "--yes"], context, "teardown-cli", 5 * 60_000, true);
  } catch { ok = false; }
  const selections = [
    { kind: "container", args: ["container", "ls", "-a", "--filter", `name=^/${context.resourceBase}-r[0-9]+$`, "--format", "{{.ID}}"] },
    { kind: "container", args: ["container", "ls", "-a", "--filter", `name=^/${context.probeName}$`, "--format", "{{.ID}}"] },
    { kind: "image", args: ["image", "ls", "-a", "--filter", `label=org.omega.deploy.name=${context.name}`, "--format", "{{.ID}}"] },
    { kind: "volume", args: ["volume", "ls", "--filter", `name=^${context.resourceBase}-data$`, "--format", "{{.Name}}"] }
  ];
  for (const selection of selections) {
    try {
      const stdout = await checked("docker", selection.args, context, `list-owned-${selection.kind}`, 60_000, true);
      const resources = [...new Set(stdout.trim().split(/\s+/).filter(Boolean))];
      requireCheck(resources.every((id) => selection.kind === "volume" ? id === `${context.resourceBase}-data` : /^(?:sha256:)?[a-f0-9]{12,64}$/.test(id)));
      for (const resource of resources) {
        // Never prune globally and never force-remove an image that another container may still use.
        const args = selection.kind === "container" ? ["container", "rm", "--force", resource] : [selection.kind, "rm", resource];
        await checked("docker", args, context, `remove-owned-${selection.kind}`, 60_000, true);
      }
      const remaining = await checked("docker", selection.args, context, `verify-owned-${selection.kind}-absent`, 60_000, true);
      requireCheck(remaining.trim() === "");
    } catch { ok = false; }
  }
  try {
    const inspected = await command("docker", ["image", "inspect", context.runtimeImage], context, "inspect-owned-runtime-for-cleanup", 60_000, true);
    if (successful(inspected)) await checked("docker", ["image", "rm", context.runtimeImage], context, "remove-owned-runtime", 60_000, true);
    else requireCheck(missingImage(inspected));
    const gone = await command("docker", ["image", "inspect", context.runtimeImage], context, "verify-owned-runtime-absent", 60_000, true);
    requireCheck(missingImage(gone));
  } catch { ok = false; }
  context.report.teardown = { ok };
}

async function runMode(mode, common) {
  const modeReport = { mode, checks: [], commands: [], image: { ok: false }, unchanged: false, teardown: { ok: false }, ok: false };
  common.report.modes.push(modeReport);
  const name = `node-image-${common.id}-${mode}`, directory = path.join(common.scratch, mode), project = path.join(directory, "project");
  let context, portReservation, released = false, before;
  const started = performance.now();
  try {
    await mkdir(project, { recursive: true, mode: 0o700 });
    const cli = common.clis[mode];
    const env = await environmentAt(path.join(directory, "environment"));
    context = { mode, project, cli, env, name, runtimeImage: `omega-node-image-${common.id}-${mode}:runtime`,
      probeName: `${name}-probe`, resourceBase: `omega-deploy-${name}`, report: modeReport, runtimeHashes: common.runtimeHashes };
    await copyFile(common.fixture, path.join(project, "agent.mjs"), constants.COPYFILE_EXCL);
    before = await digest(path.join(project, "agent.mjs"));
    requireCheck(before === FIXTURE_HASH);
    const manifest = { name, entries: [], bridge: { command: ["omega-bridge-node", "agent.mjs:invoke"] } };
    const manifestFile = await open(path.join(project, "omega.studio.json"), "wx", 0o600);
    try { await manifestFile.writeFile(`${JSON.stringify(manifest, null, 2)}\n`); } finally { await manifestFile.close(); }
    modeReport.sourceHashes = { fixtureBefore: await digest(common.fixture), agentBefore: before, cli: await digest(cli) };
    portReservation = await reservePort(common.ports);
    context.port = portReservation.port;
    modeReport.port = context.port;
    await portReservation.release();
    released = true;
    const deployed = await command(process.execPath, [cli, "deploy", "--project", project, "--local-docker",
      "--name", name, "--port", String(context.port), "--runtime-image", context.runtimeImage, "--rebuild-runtime",
      "--json", "--timeout", "600"], context, "deploy", 20 * 60_000);
    requireCheck(successful(deployed));
    const details = JSON.parse(deployed.stdout);
    // Runtime filesystem/import checks are separate from the actual child HTTP and thread/run checks.
    await inspectRuntime(context);
    await clientChecks(context, details, common.connect);
  } catch {
    modeReport.error = "Requested local Docker image or client acceptance did not complete.";
  } finally {
    if (portReservation && !released) { try { await portReservation.release(); } catch { modeReport.error = "Port reservation cleanup failed."; } }
    if (context) await cleanupOwned(context);
    try {
      const agentAfter = await digest(path.join(project, "agent.mjs")), fixtureAfter = await digest(common.fixture);
      modeReport.sourceHashes = { ...modeReport.sourceHashes, agentAfter, fixtureAfter };
      modeReport.unchanged = before === FIXTURE_HASH && agentAfter === before && fixtureAfter === FIXTURE_HASH;
    } catch { modeReport.unchanged = false; }
    modeReport.ms = performance.now() - started;
    modeReport.ok = !modeReport.error && modeReport.image.ok && modeReport.unchanged && modeReport.teardown.ok
      && modeReport.checks.length === 2 && modeReport.checks.every((check, index) => check.id === ["C1", "C2"][index] && check.ok === true);
  }
}

async function main() {
  const options = argumentsOf(process.argv.slice(2));
  const serverRoot = await realpath(options["--server-root"]), out = options["--out"];
  // A caller must choose a new output file; no report or existing evidence is overwritten.
  const output = await open(out, "wx", 0o600);
  const report = { schemaVersion: 1, startedAt: new Date().toISOString(), requestedMode: options["--mode"],
    evidence: "local-docker-explicit-manifest", c2Tier: "caller-mediated-replay", nativeSdkStateClaim: false,
    implicitActivationClaim: false, standaloneQualification: "NOT_RUN_RELEASE_GATE_PENDING",
    modelStandin: false, providerKeysForwarded: false, modes: [], scratchRemoved: false, ok: false };
  let scratch;
  const started = performance.now();
  try {
    const modes = options["--mode"] === "both" ? ["checkout", "package"] : [options["--mode"]];
    const clis = { checkout: path.join(serverRoot, "packages/cli/dist/index.js"), package: path.join(serverRoot, "packages/cli/dist-bundle/omega-launch.cjs") };
    // Missing requested artifacts are a failure before any deployment, never a silently skipped mode.
    for (const mode of modes) await access(clis[mode], constants.R_OK);
    const sdk = path.join(serverRoot, "packages/sdk/dist/index.js");
    const fixture = path.join(serverRoot, "packages/bridge-runtime-node/fixtures/callables/sync.mjs");
    requireCheck(await digest(fixture) === FIXTURE_HASH);
    const runtimeHashes = {
      runtime: await digest(path.join(serverRoot, "packages/bridge-runtime-node/dist/runtime.mjs")),
      registry: await digest(path.join(serverRoot, "packages/bridge-runtime-node/dist/registry.mjs"))
    };
    report.sourceHashes = { fixture: FIXTURE_HASH, sdk: await digest(sdk), ...runtimeHashes };
    const { connect } = await import(pathToFileURL(sdk).href);
    requireCheck(typeof connect === "function");
    const parent = path.join(serverRoot, ".omega");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const resolvedParent = await realpath(parent);
    requireCheck(within(serverRoot, resolvedParent) && !resolvedParent.split(path.sep).includes("core-out"));
    scratch = await mkdtemp(path.join(resolvedParent, "node-image-acceptance-"));
    requireCheck(!within(scratch, out));
    const common = { scratch, clis, fixture, connect, report, runtimeHashes, id: randomUUID().replaceAll("-", "").slice(0, 16), ports: new Set() };
    for (const mode of modes) {
      if (interrupted.signal.aborted) throw new Error("Acceptance interrupted.");
      await runMode(mode, common);
    }
    requireCheck(report.modes.length === modes.length && report.modes.every((item) => item.ok));
  } catch {
    report.error = "Requested acceptance did not complete; no raw subprocess or authentication data is included.";
  } finally {
    if (scratch) {
      try { await rm(scratch, { recursive: true, force: true }); report.scratchRemoved = true; }
      catch { report.error = "Acceptance scratch cleanup failed."; }
    }
    report.ms = performance.now() - started;
    report.finishedAt = new Date().toISOString();
    report.ok = !report.error && !interrupted.signal.aborted && report.scratchRemoved && report.modes.length > 0 && report.modes.every((item) => item.ok);
    try { await output.writeFile(`${JSON.stringify(report, null, 2)}\n`); } finally { await output.close(); }
  }
  process.exitCode = report.ok ? 0 : 1;
}

// Do not serialize thrown errors: even import/CLI failures can carry paths or environment-derived text.
await main().catch(() => { process.stderr.write("Acceptance could not complete or write its structured report.\n"); process.exitCode = 1; });
