// Authored no-manifest local-Docker acceptance. Run only on a prepared Docker VM.
// Requires an already-built checkout CLI, public SDK and Node bridge runtime.
// This is real Mastra + native-model-only simulation and caller-mediated replay,
// NOT an official quickstart, native SDK persistence, live-provider or standalone proof.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const FILES = ["agent.mjs", "model.mjs", "model-env.mjs", "package.json"];
const MANIFESTS = ["omega.studio.json", "langgraph.json"];
const VERSIONS = { "@mastra/core": "1.83.0", zod: "4.6.7" };
const RUNTIME = "/srv/omega/node_modules/@omega/studio-adapter-bridge/dist/node_runtime/runtime.mjs";
const interrupted = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => interrupted.abort());
const requireCheck = (condition) => { if (!condition) throw new Error("Acceptance condition was not satisfied."); };
const within = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const validHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const digest = async (file) => createHash("sha256").update(await readFile(file)).digest("hex");
const hashFiles = async (directory) => Object.fromEntries(await Promise.all(FILES.map(async (name) => [name, await digest(path.join(directory, name))])));
const sameHashes = (left, right) => FILES.every((name) => validHash(left?.[name]) && left[name] === right?.[name]);
async function absent(file) {
  try { await lstat(file); return false; } catch (error) { if (error.code === "ENOENT") return true; throw error; }
}
const noManifests = async (directory) => (await Promise.all(MANIFESTS.map((name) => absent(path.join(directory, name))))).every(Boolean);

function argumentsOf(argv) {
  const options = { "--server-root": process.cwd() }, seen = new Set();
  for (let at = 0; at < argv.length; at += 2) {
    const key = argv[at], value = argv[at + 1];
    requireCheck(["--server-root", "--out"].includes(key) && !seen.has(key));
    requireCheck(typeof value === "string" && value !== "" && !value.startsWith("--"));
    seen.add(key); options[key] = value;
  }
  requireCheck(path.isAbsolute(options["--server-root"]));
  requireCheck(typeof options["--out"] === "string" && path.isAbsolute(options["--out"])
    && path.extname(options["--out"]) === ".json");
  return options;
}

async function environmentAt(directory) {
  for (const name of ["home", "tmp", "config", "cache", "docker"])
    await mkdir(path.join(directory, name), { recursive: true, mode: 0o700 });
  // Empty, dedicated npm configs: no user npmrc, provider environment, proxy, remote
  // Docker endpoint, NODE_OPTIONS, or host Docker credentials are forwarded.
  for (const name of ["npm-user", "npm-global"]) {
    const file = await open(path.join(directory, name), "wx", 0o600);
    await file.close();
  }
  return {
    PATH: process.env.PATH ?? `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: path.join(directory, "home"), TMPDIR: path.join(directory, "tmp"),
    XDG_CONFIG_HOME: path.join(directory, "config"), XDG_CACHE_HOME: path.join(directory, "cache"),
    DOCKER_CONFIG: path.join(directory, "docker"), DOCKER_HOST: "unix:///var/run/docker.sock",
    NPM_CONFIG_USERCONFIG: path.join(directory, "npm-user"), NPM_CONFIG_GLOBALCONFIG: path.join(directory, "npm-global"),
    NPM_CONFIG_CACHE: path.join(directory, "cache"), NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
    NPM_CONFIG_FETCH_RETRIES: "0", NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false",
    CI: "1", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off",
    MASTRA_TELEMETRY_DISABLED: "true", MASTRA_OFFLINE: "true"
  };
}

function successful(result) {
  return result.code === 0 && result.signal === null && !result.spawnError && !result.ioError
    && !result.timedOut && !result.overflow && !result.cancelled && !result.rateLimited;
}
function missingImage(result) {
  return Number.isInteger(result.code) && result.code !== 0 && result.signal === null && !result.spawnError
    && !result.ioError && !result.timedOut && !result.overflow && !result.cancelled && !result.rateLimited
    && /no such (image|object)/i.test(result.stderr);
}
function stopFor429(context) {
  context.report.rateLimited = true;
  interrupted.abort();
}

// Subprocess output is used only in memory, never printed or included in reports.
// Metadata includes exits/counts/flags only. No command, credential, log or environment dump.
async function command(program, args, context, operation, timeoutMs = 60_000, cleanup = false) {
  if (!cleanup) requireCheck(!interrupted.signal.aborted);
  const started = performance.now();
  const result = await new Promise((resolve) => {
    let stdout = "", stderr = "", stdoutBytes = 0, stderrBytes = 0;
    let spawnError = false, ioError = false, timedOut = false, overflow = false, cancelled = false, rateLimited = false;
    let escalation;
    const child = spawn(program, args, { cwd: context.serverRoot, env: context.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const terminate = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* Already exited. */ }
      escalation ??= setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ } }, 2_000);
    };
    const cancel = () => { cancelled = true; terminate(); };
    if (!cleanup) {
      interrupted.signal.addEventListener("abort", cancel, { once: true });
      if (interrupted.signal.aborted) cancel();
    }
    const timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
    let stdoutTail = "", stderrTail = "";
    const receive = (chunk, isError) => {
      const text = chunk.toString("utf8"), tail = (isError ? stderrTail : stdoutTail) + text;
      if (isError) { stderrBytes += chunk.length; stderrTail = tail.slice(-256); }
      else { stdoutBytes += chunk.length; stdoutTail = tail.slice(-256); }
      if (/(?:\b429\b|\bE429\b|too many requests)/i.test(tail)) {
        rateLimited = true; stopFor429(context); terminate();
      }
      if (stdoutBytes + stderrBytes > 4 * 1024 * 1024) { overflow = true; terminate(); return; }
      if (isError) stderr = (stderr + text).slice(-64_000); else stdout += text;
    };
    child.stdout.on("data", (chunk) => receive(chunk, false));
    child.stderr.on("data", (chunk) => receive(chunk, true));
    child.stdin.on("error", (error) => { if (error.code !== "EPIPE") { ioError = true; terminate(); } });
    child.stdout.on("error", () => { ioError = true; terminate(); });
    child.stderr.on("error", () => { ioError = true; terminate(); });
    child.on("error", () => { spawnError = true; });
    child.on("close", (code, signal) => {
      clearTimeout(timer); clearTimeout(escalation);
      interrupted.signal.removeEventListener("abort", cancel);
      resolve({ code, signal, stdout, stderr, stdoutBytes, stderrBytes, spawnError, ioError,
        timedOut, overflow, cancelled, rateLimited, ms: performance.now() - started });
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
async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  requireCheck(address !== null && typeof address === "object");
  return { port: address.port, release: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

async function prepare(context) {
  const { report, fixture, project } = context;
  report.sourceHashes.fixtureBefore = await hashFiles(fixture);
  requireCheck(await noManifests(fixture));
  for (const name of FILES) await copyFile(path.join(fixture, name), path.join(project, name), constants.COPYFILE_EXCL);
  report.sourceHashes.projectBefore = await hashFiles(project);
  requireCheck(sameHashes(report.sourceHashes.fixtureBefore, report.sourceHashes.projectBefore));
  const pkg = JSON.parse(await readFile(path.join(project, "package.json"), "utf8"));
  requireCheck(pkg.type === "module" && !Object.hasOwn(pkg, "omega") && !Object.hasOwn(pkg, "bridge")
    && !Object.hasOwn(pkg, "scripts") && Object.keys(pkg.dependencies ?? {}).length === 2
    && Object.entries(VERSIONS).every(([name, version]) => pkg.dependencies[name] === version));
  report.noManifest.beforePrepare = await noManifests(project);
  requireCheck(report.noManifest.beforePrepare);
  await checked("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund",
    "--prefix", project], context, "prepare-lock", 10 * 60_000);
  const lockFile = path.join(project, "package-lock.json"), lock = JSON.parse(await readFile(lockFile, "utf8"));
  requireCheck(lock.lockfileVersion >= 2 && Object.entries(VERSIONS).every(([name, version]) =>
    lock.packages?.[""]?.dependencies?.[name] === version && lock.packages?.[`node_modules/${name}`]?.version === version));
  requireCheck(await absent(path.join(project, "node_modules")));
  report.sourceHashes.lockBefore = await digest(lockFile);
  report.noManifest.afterPrepare = await noManifests(project);
  requireCheck(report.noManifest.afterPrepare && sameHashes(report.sourceHashes.projectBefore, await hashFiles(project)));
  report.dependencies = { lockOnlyPreparation: true, noHostNodeModules: true,
    productionInstall: "DELEGATED_TO_EXISTING_DEPLOYMENT_STAGE", versions: VERSIONS };
}

function imageProbe(context, workingDir, mountDestinations) {
  // Inspect only fixed candidate roots, never a recursive filesystem search. The
  // configured working directory is preferred; the remaining roots cover image layouts.
  const candidates = [...new Set([workingDir, "/app", "/app/project", "/project", "/srv/omega/app", "/srv/omega/project"]
    .filter((value) => typeof value === "string" && value.startsWith("/")).map((value) => path.posix.normalize(value)))];
  return `
    import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { dirname, join, relative, isAbsolute, sep } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const demand = ok => { if (!ok) throw new Error('Image probe failed'); };
    const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
    const missing = file => { try { lstatSync(file); return false; } catch (error) { if (error.code === 'ENOENT') return true; throw error; } };
    const entry = ${JSON.stringify(RUNTIME)};
    const expected = ${JSON.stringify(context.report.sourceHashes.projectBefore)};
    const lockHash = ${JSON.stringify(context.report.sourceHashes.lockBefore)};
    const files = ${JSON.stringify(FILES)}, versions = ${JSON.stringify(VERSIONS)};
    const roots = ${JSON.stringify(candidates)}.filter(root => files.every(name => existsSync(join(root, name)) && digest(join(root, name)) === expected[name]));
    const realRoots = [...new Set(roots.map(root => realpathSync(root)))];
    demand(realRoots.length === 1);
    const project = realRoots[0];
    demand(${JSON.stringify(MANIFESTS)}.every(name => missing(join(project, name))));
    demand(digest(join(project, 'package-lock.json')) === lockHash);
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
    const installed = {};
    const packageFiles = Object.keys(versions).map(name => join(project, 'node_modules', name, 'package.json'));
    for (const name of Object.keys(versions)) {
      const file = join(project, 'node_modules', name, 'package.json');
      demand(realpathSync(file) === file);
      installed[name] = JSON.parse(readFileSync(file, 'utf8')).version;
      demand(installed[name] === versions[name]);
    }
    // The fresh deployed container must not mask these image files with host mounts.
    const protectedFiles = [entry, launcher, ...registries, ...packageFiles,
      ...files.map(name => join(project, name)), join(project, 'package-lock.json')];
    for (const destination of ${JSON.stringify(mountDestinations)}) for (const file of protectedFiles) {
      const rel = relative(destination, file);
      demand(!(rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))));
    }
    // Registry import only: never import the fixture or invoke an inference/descriptor endpoint here.
    for (const registry of registries) await import(pathToFileURL(registry).href);
    console.log(JSON.stringify({ ok: true, nonRoot: true, nodeVersion: process.versions.node,
      rootOwnedReadOnly: true, executableLauncher: true, registryImports: registries.length,
      projectRootDetected: true, projectFilesNotMounted: true, noManifest: true, versions: installed,
      fixtureHashes: Object.fromEntries(files.map(name => [name, digest(join(project, name))])),
      lockHash: digest(join(project, 'package-lock.json')),
      sourceHashes: { runtime: digest(entry), launcher: digest(launcher), registries: registries.map(digest) } }));
  `;
}

async function imageMetadata(image, context, operation) {
  // Select metadata fields, not image/container environment or credential-bearing logs.
  const format = '{"id":{{json .Id}},"user":{{json .Config.User}},"source":{{json (index .Config.Labels "org.omega.runtime.source")}},"contract":{{json (index .Config.Labels "org.omega.runtime.contract")}}}';
  const metadata = JSON.parse(await checked("docker", ["image", "inspect", "--format", format, image], context, operation));
  requireCheck(/^sha256:[a-f0-9]{64}$/.test(metadata.id) && metadata.user === "node"
    && metadata.source === "checkout" && metadata.contract === "6");
  return metadata;
}
async function inspectImages(context) {
  const runtime = await imageMetadata(context.runtimeImage, context, "inspect-runtime");
  const ids = (await checked("docker", ["container", "ls", "--filter", `name=^/${context.resourceBase}-r[0-9]+$`,
    "--format", "{{.ID}}"], context, "locate-owned-container")).trim().split(/\s+/).filter(Boolean);
  requireCheck(ids.length === 1 && /^[a-f0-9]{12,64}$/.test(ids[0]));
  const format = '{"image":{{json .Image}},"workingDir":{{json .Config.WorkingDir}},"mountDestinations":[{{range .Mounts}}{{json .Destination}},{{end}}null]}';
  const container = JSON.parse(await checked("docker", ["container", "inspect", "--format", format, ids[0]], context, "inspect-owned-container"));
  requireCheck(/^sha256:[a-f0-9]{64}$/.test(container.image) && Array.isArray(container.mountDestinations));
  const mounts = container.mountDestinations.filter((item) => item !== null);
  requireCheck(mounts.every((item) => typeof item === "string" && item.startsWith("/")));
  const application = await imageMetadata(container.image, context, "inspect-application-image");
  const observed = JSON.parse(await checked("docker", ["run", "--rm", "--name", context.probeName, "--network", "none",
    "--read-only", "--entrypoint", "node", application.id, "--input-type=module", "-e",
    imageProbe(context, container.workingDir, mounts)], context, "probe-application-image", 60_000));
  requireCheck(observed.ok === true && observed.nonRoot === true && observed.rootOwnedReadOnly === true
    && observed.executableLauncher === true && observed.projectRootDetected === true && observed.projectFilesNotMounted === true
    && observed.noManifest === true && /^\d+\.\d+\.\d+$/.test(observed.nodeVersion)
    && Number.isInteger(observed.registryImports) && observed.registryImports > 0);
  const hashes = observed.sourceHashes;
  requireCheck(hashes && Array.isArray(hashes.registries) && hashes.registries.length === observed.registryImports
    && [hashes.runtime, hashes.launcher, ...hashes.registries].every(validHash)
    && hashes.runtime === context.runtimeHashes.runtime && hashes.registries.includes(context.runtimeHashes.registry));
  requireCheck(sameHashes(context.report.sourceHashes.projectBefore, observed.fixtureHashes)
    && observed.lockHash === context.report.sourceHashes.lockBefore
    && Object.entries(VERSIONS).every(([name, version]) => observed.versions?.[name] === version));
  context.report.noManifest.container = true;
  context.report.sourceHashes.container = Object.fromEntries(FILES.map((name) => [name, observed.fixtureHashes[name]]));
  context.report.sourceHashes.containerLock = observed.lockHash;
  context.report.image = { ok: true, source: "checkout", contract: 6, defaultUser: "node", nonRoot: true,
    runtimeId: runtime.id, applicationId: application.id, nodeVersion: observed.nodeVersion,
    versions: VERSIONS, registryImports: observed.registryImports, registryImportedWithoutNetwork: true,
    inferenceRequests: 0, projectFilesNotMounted: true, rootOwnedReadOnly: true, executableLauncher: true,
    sourceHashes: { runtime: hashes.runtime, launcher: hashes.launcher, registries: hashes.registries } };
}

async function credentialFor(details, project) {
  requireCheck(typeof details.tokenFile === "string" && path.isAbsolute(details.tokenFile));
  const root = await realpath(project), candidate = await realpath(details.tokenFile);
  requireCheck(within(root, candidate));
  const info = await stat(candidate);
  requireCheck(info.isFile() && info.size > 0 && info.size <= 4096);
  // Only the fresh deployment credential inside this fresh project is read. Never
  // print it, copy it, put it in a URL/argument, or read a pre-existing token file.
  const token = (await readFile(candidate, "utf8")).trim();
  requireCheck(/^[\x21-\x7e]+$/.test(token) && !token.startsWith("sha256:"));
  return token;
}
async function clientChecks(context, details, connect) {
  const { report } = context;
  requireCheck(details.url === `http://127.0.0.1:${context.port}` && details.runtimeBuilt === true
    && details.runtimeImage === context.runtimeImage && Array.isArray(details.entries) && details.entries.length === 1
    && details.entries.every((entry) => entry.status === "ready" && entry.error == null && entry.loadError == null));
  let token = await credentialFor(details, context.project), bearerRequests = 0, postRequests = 0, postAllowance = 0;
  const transport = { bearerRequests: 0, postRequests: 0, postRetries: 0, bearerHeaderOnly: true };
  report.transport = transport;
  const fetchOnce = async (input, init = {}) => {
    requireCheck(!interrupted.signal.aborted);
    const response = await fetch(input, { ...init, redirect: "manual", credentials: "omit",
      signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(90_000), ...(init.signal ? [init.signal] : [])]) });
    if (response.status === 429) {
      stopFor429(context); await response.body?.cancel(); throw new Error("Acceptance rate limited.");
    }
    return response;
  };
  try {
    const endpoint = details.url;
    const boundedFetch = async (input, init = {}) => {
      const target = new URL(String(input)), method = (init.method ?? "GET").toUpperCase();
      requireCheck(target.origin === endpoint && target.pathname.startsWith("/studio/v1/")
        && !target.username && !target.password && !target.hash && ["GET", "POST"].includes(method));
      requireCheck(new Headers(init.headers).get("authorization") === `Bearer ${token}`);
      if (method === "POST") { requireCheck(postAllowance === 1); postAllowance = 0; postRequests += 1; }
      bearerRequests += 1;
      transport.bearerRequests = bearerRequests; transport.postRequests = postRequests;
      return fetchOnce(input, init);
    };
    const onePost = async (action) => {
      requireCheck(postAllowance === 0); postAllowance = 1;
      try { const result = await action(); requireCheck(postAllowance === 0); return result; }
      finally { postAllowance = 0; }
    };
    const client = connect(endpoint, { token, fetch: boundedFetch });
    report.checks.C1.status = "RUNNING";
    const health = await fetchOnce(`${endpoint}/health`, { signal: AbortSignal.timeout(10_000) });
    const healthStatus = health.status;
    await health.body?.cancel(); requireCheck(healthStatus === 200);
    const list = await client.entries();
    requireCheck(Array.isArray(list.entries) && list.entries.length === 1);
    const entry = list.entries[0];
    requireCheck(typeof entry.id === "string" && entry.id !== "" && entry.status === "ready"
      && entry.loadError == null && entry.error == null && entry.runnable === true && entry.framework === "@mastra/core");
    report.checks.C1 = { status: "READY_AWAITING_RUN", ok: false, entryCount: 1, mastra: true,
      allReady: true, noLoadErrors: true, independentHealthStatus: healthStatus, runnable: false };

    report.checks.C2.status = "RUNNING";
    const firstMarker = `first-${randomUUID()}`, secondMarker = `second-${randomUUID()}`, freshMarker = `fresh-${randomUUID()}`;
    const thread = await onePost(() => client.threads.create({ entryId: entry.id }));
    requireCheck(typeof thread.id === "string" && thread.id !== "");
    const modelCalls = [];
    report.checks.C2.modelCallCounts = modelCalls;
    const turn = async (threadId, marker, expected, call) => {
      // One POST allowance per public SDK operation. Unknown dispatch or body errors
      // are terminal; neither the driver nor a client retry can repeat the POST.
      const run = await onePost(() => client.runs.wait({ entry: entry.id, input: { marker } }, { threadId, signal: interrupted.signal }));
      requireCheck(typeof run.id === "string" && run.id !== "" && run.threadId === threadId
        && run.status === "succeeded" && run.error == null && typeof run.output === "string");
      const output = JSON.parse(run.output);
      requireCheck(Array.isArray(output.markers) && JSON.stringify(output.markers) === JSON.stringify(expected)
        && output.modelCall === call && output.networkAttempts === 0);
      modelCalls.push(output.modelCall);
      return run.id;
    };
    const firstRun = await turn(thread.id, firstMarker, [firstMarker], 1);
    Object.assign(report.checks.C1, { status: "COMPLETE", ok: true, runnable: true, firstModelCall: 1,
      noEarlierModelCallInServingProcess: true });
    const secondRun = await turn(thread.id, secondMarker, [firstMarker, secondMarker], 2);
    requireCheck(firstRun !== secondRun && (await client.threads.get(thread.id)).id === thread.id);
    const fresh = await onePost(() => client.threads.create({ entryId: entry.id }));
    requireCheck(typeof fresh.id === "string" && fresh.id !== "" && fresh.id !== thread.id);
    const freshRun = await turn(fresh.id, freshMarker, [freshMarker], 3);
    requireCheck(freshRun !== firstRun && freshRun !== secondRun && postRequests === 5);
    report.checks.C2 = { status: "COMPLETE", ok: true, tier: "caller-mediated-replay", successfulTurns: 2,
      sameStudioThread: true, markerPreserved: true, freshThreadNegativeControl: true, freshThreadSuccessfulTurns: 1,
      modelCallCounts: modelCalls, oneModelRequestPerRun: true, observedNetworkAttempts: 0 };
  } finally {
    token = undefined;
  }
}

async function cleanupOwned(context) {
  if (!context.deployAttempted) { context.report.teardown = { ok: true, attempted: false, notNeeded: true }; return; }
  let failures = 0;
  try {
    await checked(process.execPath, [context.cli, "deploy", "teardown", "--project", context.project,
      "--local-docker", "--name", context.name, "--yes"], context, "teardown-cli", 5 * 60_000, true);
  } catch { failures += 1; }
  // CLI teardown failures stay failures even when resource-specific cleanup succeeds.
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
        const args = selection.kind === "container" ? ["container", "rm", "--force", resource] : [selection.kind, "rm", resource];
        await checked("docker", args, context, `remove-owned-${selection.kind}`, 60_000, true);
      }
      requireCheck((await checked("docker", selection.args, context, `verify-owned-${selection.kind}-absent`, 60_000, true)).trim() === "");
    } catch { failures += 1; }
  }
  try {
    const inspected = await command("docker", ["image", "inspect", "--format", "{{.Id}}", context.runtimeImage], context, "inspect-owned-runtime-for-cleanup", 60_000, true);
    if (successful(inspected)) await checked("docker", ["image", "rm", context.runtimeImage], context, "remove-owned-runtime", 60_000, true);
    else requireCheck(missingImage(inspected));
    requireCheck(missingImage(await command("docker", ["image", "inspect", "--format", "{{.Id}}", context.runtimeImage], context, "verify-owned-runtime-absent", 60_000, true)));
  } catch { failures += 1; }
  context.report.teardown = { ok: failures === 0, attempted: true, failures };
}

async function main() {
  const options = argumentsOf(process.argv.slice(2));
  const serverRoot = await realpath(options["--server-root"]);
  const out = path.join(await realpath(path.dirname(options["--out"])), path.basename(options["--out"]));
  requireCheck(!out.split(path.sep).includes("core-out"));
  const output = await open(out, "wx", 0o600);
  const started = performance.now();
  const report = { schemaVersion: 1, startedAt: new Date().toISOString(), status: "NOT_RUN", ok: false,
    evidence: "local-docker-no-manifest-authored-fixture", realSdk: "@mastra/core", nativeModelOnlySimulation: true,
    c2Tier: "caller-mediated-replay", officialQuickstartClaim: false, nativeSdkPersistenceClaim: false,
    liveProviderClaim: false, standaloneQualification: "NOT_RUN", inheritedControls: false, providerKeysForwarded: false,
    networkGuard: "PROCESS_LOCAL_DIAGNOSTIC_NOT_OS_ISOLATION", rateLimited: false, deployAttempts: 0, deployRetries: 0,
    checks: { C1: { status: "NOT_RUN", ok: false }, C2: { status: "NOT_RUN", ok: false }, C3: { status: "NOT_RUN" } },
    commands: [], sourceHashes: {}, noManifest: { createdByDriver: false, beforePrepare: false, afterPrepare: false,
      afterDeploy: false, container: false, afterTeardown: false }, image: { ok: false }, unchanged: false,
    teardown: { ok: false, attempted: false }, scratchRemoved: false };
  let scratch, context, reservation, released = false, stage = "artifacts";
  try {
    const cli = path.join(serverRoot, "packages/cli/dist/index.js"), sdk = path.join(serverRoot, "packages/sdk/dist/index.js");
    await access(cli, constants.R_OK); await access(sdk, constants.R_OK);
    const runtimeHashes = {
      runtime: await digest(path.join(serverRoot, "packages/bridge-runtime-node/dist/runtime.mjs")),
      registry: await digest(path.join(serverRoot, "packages/bridge-runtime-node/dist/registry.mjs"))
    };
    report.sourceHashes = { cli: await digest(cli), sdk: await digest(sdk), ...runtimeHashes };
    const { connect } = await import(pathToFileURL(sdk).href);
    requireCheck(typeof connect === "function");
    const parent = path.join(serverRoot, ".omega");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const resolvedParent = await realpath(parent);
    requireCheck(within(serverRoot, resolvedParent) && !resolvedParent.split(path.sep).includes("core-out"));
    scratch = await mkdtemp(path.join(resolvedParent, "node-discovery-acceptance-"));
    requireCheck(!within(scratch, out));
    const project = path.join(scratch, "project");
    await mkdir(project, { mode: 0o700 });
    const id = randomUUID().replaceAll("-", ""), name = `node-discovery-${id.slice(0, 20)}`;
    requireCheck(/^[a-z][a-z0-9-]{0,39}$/.test(name));
    context = { serverRoot, project, cli, env: await environmentAt(path.join(scratch, "environment")),
      fixture: path.join(serverRoot, "packages/studio/fixtures/node-discovery"), name,
      runtimeImage: `omega-node-discovery-${id}:runtime`, probeName: `${name}-probe`, resourceBase: `omega-deploy-${name}`,
      report, runtimeHashes, deployAttempted: false };
    stage = "prepare";
    await prepare(context);
    reservation = await reservePort(); context.port = reservation.port;
    await reservation.release(); released = true;
    stage = "deploy";
    context.deployAttempted = true; report.deployAttempts = 1;
    // No entry/framework/image/secret override and no manifest or bridge command.
    const deployed = await checked(process.execPath, [cli, "deploy", "--project", project, "--local-docker",
      "--name", name, "--port", String(context.port), "--runtime-image", context.runtimeImage, "--rebuild-runtime",
      "--json", "--timeout", "600"], context, "deploy", 20 * 60_000);
    const details = JSON.parse(deployed);
    report.noManifest.afterDeploy = await noManifests(project); requireCheck(report.noManifest.afterDeploy);
    stage = "image-probe";
    await inspectImages(context);
    stage = "client-checks";
    await clientChecks(context, details, connect);
  } catch {
    report.failedStage = stage;
    report.error = "Requested acceptance did not complete; no subprocess, prompt or authentication data is included.";
    for (const check of [report.checks.C1, report.checks.C2])
      if (["RUNNING", "READY_AWAITING_RUN"].includes(check.status)) check.status = "FAILED";
  } finally {
    if (reservation && !released) {
      try { await reservation.release(); } catch { report.error = "Port reservation cleanup failed."; }
    }
    if (context) {
      await cleanupOwned(context);
      try {
        report.sourceHashes.fixtureAfter = await hashFiles(context.fixture);
        report.sourceHashes.projectAfter = await hashFiles(context.project);
        report.sourceHashes.lockAfter = await digest(path.join(context.project, "package-lock.json"));
        report.unchanged = sameHashes(report.sourceHashes.fixtureBefore, report.sourceHashes.fixtureAfter)
          && sameHashes(report.sourceHashes.fixtureBefore, report.sourceHashes.projectAfter)
          && report.sourceHashes.lockBefore === report.sourceHashes.lockAfter;
        report.noManifest.afterTeardown = await noManifests(context.project) && await noManifests(context.fixture);
      } catch { report.unchanged = false; }
    }
    if (scratch) {
      try { await rm(scratch, { recursive: true, force: true }); report.scratchRemoved = true; }
      catch { report.error = "Acceptance scratch cleanup failed."; }
    }
    report.ms = performance.now() - started; report.finishedAt = new Date().toISOString();
    report.ok = !report.error && !interrupted.signal.aborted && !report.rateLimited && report.image.ok
      && report.checks.C1.ok && report.checks.C2.ok && report.unchanged && report.teardown.ok && report.scratchRemoved
      && ["beforePrepare", "afterPrepare", "afterDeploy", "container", "afterTeardown"].every((key) => report.noManifest[key] === true);
    report.status = report.rateLimited || interrupted.signal.aborted ? "INCOMPLETE" : report.ok ? "COMPLETE" : "FAILED";
    try { await output.writeFile(`${JSON.stringify(report, null, 2)}\n`); } finally { await output.close(); }
  }
  process.exitCode = report.ok ? 0 : 1;
}

// No thrown error serialization: even an import failure may contain sensitive text.
await main().catch(() => { process.stderr.write("Acceptance could not complete or write its structured report.\n"); process.exitCode = 1; });
