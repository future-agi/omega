#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { fileURLToPath } from "node:url";

export const FACTORY_REQUEST_KIND = "omega-tui-sim-webarena-factory-request/v1";
export const FACTORY_RECEIPT_KIND = "omega-tui-sim-webarena-reset-receipt/v1";
export const NONCE_LABEL = "omega.tui-sim.webarena.nonce";
export const TASK_LABEL = "omega.tui-sim.webarena.task-id";
export const LEASE_LABEL = "omega.tui-sim.webarena.lease-id";
export const SITE_LABEL = "omega.tui-sim.webarena.site";
export const MANAGED_LABEL = "omega.tui-sim.webarena.factory";
export const MANAGED_LABEL_VALUE = "docker-factory-v1";

export const SHOPPING_ADMIN_IMAGE =
  "am1n3e/webarena-verified-shopping_admin@sha256:d0531dd27ed98d0c459ff9e88118bf2ed8b660b0ed99c38837db46c065a5be13";
export const GITLAB_IMAGE =
  "am1n3e/webarena-verified-gitlab@sha256:673ba94d757c5b3f4bb55751ad8b745a33bad2b987349322403cbc41035a92e0";

const MYSQL_ORACLE = Object.freeze({
  kind: "mysql",
  database: "magentodb",
  username: "magentouser",
  password: "MyPassword",
});

const SITE_DEFINITIONS = Object.freeze({
  shopping_admin: Object.freeze({
    image: SHOPPING_ADMIN_IMAGE,
    imageEnv: "TUI_SIM_WEBARENA_SHOPPING_ADMIN_IMAGE",
    containerPort: 80,
    timeoutMs: 15 * 60_000,
  }),
  gitlab: Object.freeze({
    image: GITLAB_IMAGE,
    imageEnv: "TUI_SIM_WEBARENA_GITLAB_IMAGE",
    containerPort: null,
    timeoutMs: 30 * 60_000,
  }),
});

function cleanString(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function safeText(value, name, maxLength = 200) {
  const text = cleanString(value);
  if (text === undefined || text.length > maxLength || /[\0\r\n]/u.test(text)) {
    throw new Error(`${name} must be a non-empty string without control newlines`);
  }
  return text;
}

function safeTaskId(value) {
  return safeText(value, "taskId");
}

function safeNonce(value) {
  return safeText(value, "nonce");
}

function safeLeaseId(value) {
  const leaseId = safeText(value, "leaseId", 255);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(leaseId)) {
    throw new Error("leaseId is not a valid Docker container identifier");
  }
  return leaseId;
}

function siteDefinition(site, env = process.env) {
  const definition = SITE_DEFINITIONS[site];
  if (definition === undefined) throw new Error(`unsupported WebArena site: ${site}`);
  const image = cleanString(env[definition.imageEnv]) ?? definition.image;
  if (!/@sha256:[0-9a-f]{64}$/u.test(image)) {
    throw new Error(`${definition.imageEnv} must use an immutable image digest`);
  }
  return {
    ...definition,
    image,
  };
}

export function getWebArenaSiteDefinition(site, env = process.env) {
  return siteDefinition(safeText(site, "site", 50), env);
}

function normalizedRun(result) {
  return {
    status: Number.isInteger(result?.status) ? result.status : (result?.error === undefined ? 0 : null),
    stdout: String(result?.stdout ?? ""),
    stderr: String(result?.stderr ?? ""),
    error: result?.error,
  };
}

export function runDocker(args, options = {}) {
  const spawn = options.spawn ?? spawnSync;
  return normalizedRun(spawn(options.dockerBin ?? "docker", args, {
    encoding: "utf8",
    env: options.env ?? process.env,
    timeout: options.timeout ?? 10 * 60_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
  }));
}

function dockerRunner(options) {
  if (typeof options.docker === "function") return options.docker;
  return (args, runOptions = {}) => runDocker(args, {
    spawn: options.spawn,
    dockerBin: options.dockerBin,
    env: options.env,
    ...runOptions,
  });
}

async function dockerCommand(docker, args, options = {}) {
  const run = normalizedRun(await docker(args, options));
  if (!options.allowFailure && (run.status !== 0 || run.error !== undefined)) {
    const detail = run.error?.message ?? cleanString(run.stderr) ?? cleanString(run.stdout) ?? `exit ${run.status}`;
    throw new Error(`Docker command failed: ${detail.slice(-2000)}`);
  }
  return run;
}

function parseInspect(stdout, target) {
  let values;
  try {
    values = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`docker inspect returned invalid JSON for ${target}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(values) || values.length !== 1) {
    throw new Error(`docker inspect did not return exactly one container for ${target}`);
  }
  return values[0];
}

async function inspectContainer(docker, target, options = {}) {
  const run = await dockerCommand(docker, ["inspect", target], { allowFailure: options.allowMissing === true });
  if (run.status !== 0 || run.error !== undefined) {
    if (options.allowMissing === true) return undefined;
    const detail = run.error?.message ?? cleanString(run.stderr) ?? `exit ${run.status}`;
    throw new Error(`could not inspect WebArena container ${target}: ${detail}`);
  }
  return parseInspect(run.stdout, target);
}

function expectedLabels({ taskId, nonce, leaseId, site }) {
  return {
    [MANAGED_LABEL]: MANAGED_LABEL_VALUE,
    [NONCE_LABEL]: nonce,
    [TASK_LABEL]: taskId,
    [LEASE_LABEL]: leaseId,
    ...(site === undefined ? {} : { [SITE_LABEL]: site }),
  };
}

function assertOwnedContainer(inspected, expected) {
  const labels = inspected?.Config?.Labels ?? {};
  for (const [key, value] of Object.entries(expectedLabels(expected))) {
    if (labels[key] !== value) {
      throw new Error(`refusing to remove WebArena container: label ${key} does not match the lease`);
    }
  }
  const id = cleanString(inspected?.Id);
  if (id === undefined) throw new Error("WebArena container inspect result has no id");
  return id;
}

async function removeOwnedContainer(docker, target, expected, options = {}) {
  const inspected = await inspectContainer(docker, target, { allowMissing: options.allowMissing === true });
  if (inspected === undefined) return false;
  const id = assertOwnedContainer(inspected, expected);
  await dockerCommand(docker, ["rm", "--force", id]);
  const remaining = await inspectContainer(docker, id, { allowMissing: true });
  if (remaining !== undefined) throw new Error(`Docker reported removal but lease container ${id} still exists`);
  return true;
}

function containerName(site, taskId, nonce) {
  const taskSlug = taskId.toLowerCase().replace(/[^a-z0-9_.-]+/gu, "-").replace(/^[^a-z0-9]+/u, "").slice(0, 32) || "task";
  const taskHash = createHash("sha256").update(taskId).digest("hex").slice(0, 8);
  const nonceHash = createHash("sha256").update(nonce).digest("hex").slice(0, 12);
  const siteSlug = site === "shopping_admin" ? "admin" : "gitlab";
  return `omega-wa-${siteSlug}-${taskSlug}-${taskHash}-${nonceHash}`;
}

function selectedPort(options, attempt, site) {
  const choosePort = options.choosePort ?? ((index) => site === "gitlab" && index === 0 ? 8023 : randomInt(20_000, 60_000));
  const port = Number(choosePort(attempt));
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new Error(`port allocator returned invalid TCP port: ${port}`);
  }
  return port;
}

function portConflict(run) {
  return /address already in use|port is already allocated|bind.*failed|failed to bind/iu.test(`${run.stderr}\n${run.stdout}`);
}

function hostPortBinding(inspected, containerPort) {
  const bindings = inspected?.NetworkSettings?.Ports?.[`${containerPort}/tcp`];
  if (!Array.isArray(bindings)) return undefined;
  const binding = bindings.find((entry) => entry?.HostIp === "127.0.0.1") ?? bindings[0];
  const port = Number(binding?.HostPort);
  return Number.isInteger(port) && port > 0 ? port : undefined;
}

async function startContainer(request, definition, options) {
  const docker = dockerRunner(options);
  const leaseId = containerName(request.site, request.taskId, request.nonce);
  const expected = { ...request, leaseId };
  const attempts = options.portAttempts ?? 20;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const hostPort = selectedPort(options, attempt, request.site);
    const containerPort = request.site === "gitlab" ? hostPort : definition.containerPort;
    const targetBaseUrl = `http://127.0.0.1:${hostPort}`;
    const labels = expectedLabels(expected);
    const args = ["run", "--detach", "--name", leaseId, "--platform", "linux/amd64"];
    for (const [key, value] of Object.entries(labels)) args.push("--label", `${key}=${value}`);
    args.push("--publish", `127.0.0.1:${hostPort}:${containerPort}`);
    args.push(
      "--env", "WA_ENV_CTRL_ENABLE=false",
      "--env", `WA_ENV_CTRL_EXTERNAL_SITE_URL=${targetBaseUrl}`,
    );
    args.push(definition.image);

    const run = await dockerCommand(docker, args, { allowFailure: true, timeout: definition.timeoutMs });
    if (run.status !== 0 || run.error !== undefined) {
      const failed = await inspectContainer(docker, leaseId, { allowMissing: true });
      if (failed !== undefined) await removeOwnedContainer(docker, leaseId, expected);
      if (portConflict(run) && attempt + 1 < attempts) continue;
      const detail = run.error?.message ?? cleanString(run.stderr) ?? cleanString(run.stdout) ?? `exit ${run.status}`;
      throw new Error(`could not start WebArena ${request.site} container: ${detail.slice(-2000)}`);
    }

    try {
      const inspected = await inspectContainer(docker, leaseId);
      assertOwnedContainer(inspected, expected);
      if (inspected?.State?.Running !== true) throw new Error("new WebArena container is not running");
      if (hostPortBinding(inspected, containerPort) !== hostPort) {
        throw new Error("Docker did not publish the requested collision-free loopback port");
      }
      return { container: leaseId, containerId: inspected.Id, containerPort, docker, hostPort, leaseId, targetBaseUrl };
    } catch (error) {
      try {
        await removeOwnedContainer(docker, leaseId, expected, { allowMissing: true });
      } catch (cleanupError) {
        const first = error instanceof Error ? error.message : String(error);
        const second = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new Error(`${first}; cleanup also failed: ${second}`);
      }
      throw error;
    }
  }
  throw new Error(`could not allocate a collision-free host port after ${attempts} attempts`);
}

async function waitForProbe(probe, options) {
  const intervalMs = options.intervalMs ?? 2_000;
  const timeoutMs = options.timeoutMs;
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const attempts = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  let detail = "not ready";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await probe();
    if (result?.ok === true) return result;
    detail = cleanString(result?.detail) ?? detail;
    if (attempt + 1 < attempts) await sleep(intervalMs);
  }
  throw new Error(`WebArena health check timed out: ${detail}`);
}

function assertStillRunning(inspected) {
  if (inspected?.State?.Running === true) return;
  const status = cleanString(inspected?.State?.Status) ?? "unknown";
  const error = cleanString(inspected?.State?.Error);
  throw new Error(`WebArena container stopped during startup (status ${status}${error ? `: ${error}` : ""})`);
}

async function fetchHealth(url, pattern, options) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  try {
    const response = await fetchImpl(url, {
      redirect: "follow",
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(options.httpTimeoutMs ?? 10_000) : undefined,
    });
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status} from ${url}` };
    const finalUrl = new URL(response.url || url);
    if (finalUrl.origin !== new URL(url).origin) {
      return { ok: false, detail: `HTTP redirected outside the leased target origin to ${finalUrl.origin}` };
    }
    const body = await response.text();
    if (!pattern.test(body)) return { ok: false, detail: `HTTP response from ${url} did not identify the expected site` };
    return { ok: true, finalUrl: finalUrl.toString() };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function waitForShoppingDatabase(started, definition, options) {
  await waitForProbe(async () => {
    const inspected = await inspectContainer(started.docker, started.container);
    assertStillRunning(inspected);
    const run = await dockerCommand(started.docker, [
      "exec", started.container, "mysqladmin", "ping", "-u", MYSQL_ORACLE.username, `-p${MYSQL_ORACLE.password}`,
    ], { allowFailure: true, timeout: 30_000 });
    return run.status === 0 && /alive/iu.test(run.stdout)
      ? { ok: true }
      : { ok: false, detail: cleanString(run.stderr) ?? "Magento MySQL is not ready" };
  }, {
    intervalMs: options.healthIntervalMs,
    sleep: options.sleep,
    timeoutMs: options.healthTimeoutMs ?? definition.timeoutMs,
  });
}

async function configureShoppingAdmin(started) {
  const baseUrl = `${started.targetBaseUrl}/`;
  const commands = [
    ["php", "/var/www/magento2/bin/magento", "setup:store-config:set", `--base-url=${baseUrl}`],
    ["mysql", "-u", MYSQL_ORACLE.username, `-p${MYSQL_ORACLE.password}`, MYSQL_ORACLE.database, "-e",
      `UPDATE core_config_data SET value = '${baseUrl}' WHERE path = 'web/secure/base_url';`],
    ["php", "/var/www/magento2/bin/magento", "config:set", "admin/security/password_is_forced", "0"],
    ["php", "/var/www/magento2/bin/magento", "config:set", "admin/security/password_lifetime", "0"],
    ["php", "/var/www/magento2/bin/magento", "cache:flush"],
  ];
  for (const command of commands) {
    await dockerCommand(started.docker, ["exec", started.container, ...command], { timeout: 5 * 60_000 });
  }
}

async function stabilizeShoppingAdminPhp(started, options) {
  if ((options.hostArch ?? process.arch) !== "arm64") return;
  await dockerCommand(started.docker, [
    "exec",
    started.container,
    "sh",
    "-c",
    "printf 'opcache.enable=0\\nopcache.enable_cli=0\\n' > /usr/local/etc/php/conf.d/zz-omega-emulation.ini",
  ], { timeout: 30_000 });
  await dockerCommand(
    started.docker,
    ["exec", started.container, "supervisorctl", "stop", "php-fpm"],
    { allowFailure: true, timeout: 30_000 },
  );
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const phpFpmStatus = async () => cleanString((await dockerCommand(
    started.docker,
    ["exec", started.container, "supervisorctl", "status", "php-fpm"],
    { allowFailure: true, timeout: 30_000 },
  )).stdout) ?? "";
  // supervisor reports "spawn error" when start races an incomplete stop, so
  // wait for a settled (non-transitional) state before starting, then retry
  // start until php-fpm is actually RUNNING.
  const settleDelay = options.phpRestartDelayMs ?? 2_000;
  const maxAttempts = options.phpRestartAttempts ?? 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const before = await phpFpmStatus();
    if (/STARTING|STOPPING/.test(before)) { await sleep(settleDelay); continue; }
    await sleep(settleDelay);
    const start = await dockerCommand(
      started.docker,
      ["exec", started.container, "supervisorctl", "start", "php-fpm"],
      { allowFailure: true, timeout: 30_000 },
    );
    const after = await phpFpmStatus();
    if (/RUNNING/.test(after) || /already started/i.test(cleanString(start.stdout) ?? "")) return;
    if (attempt === maxAttempts) {
      throw new Error(`Docker command failed: php-fpm did not reach RUNNING after ${maxAttempts} attempts (last status: ${after || "unknown"})`);
    }
    await sleep(settleDelay);
  }
}

async function waitForShoppingHealth(started, definition, options) {
  const targetUrl = `${started.targetBaseUrl}/admin/`;
  await waitForProbe(async () => {
    const inspected = await inspectContainer(started.docker, started.container);
    assertStillRunning(inspected);
    const database = await dockerCommand(started.docker, [
      "exec", started.container, "mysql", "-u", MYSQL_ORACLE.username, `-p${MYSQL_ORACLE.password}`,
      "-N", "-B", MYSQL_ORACLE.database, "-e", "SELECT 1;",
    ], { allowFailure: true, timeout: 30_000 });
    if (database.status !== 0 || cleanString(database.stdout) !== "1") {
      return { ok: false, detail: cleanString(database.stderr) ?? "Magento oracle database query failed" };
    }
    return fetchHealth(targetUrl, /Magento|admin-login|page-title/iu, options);
  }, {
    intervalMs: options.healthIntervalMs,
    sleep: options.sleep,
    timeoutMs: options.healthTimeoutMs ?? definition.timeoutMs,
  });
  return targetUrl;
}

async function waitForGitLabHealth(started, definition, options) {
  const targetUrl = `${started.targetBaseUrl}/`;
  await waitForProbe(async () => {
    const inspected = await inspectContainer(started.docker, started.container);
    assertStillRunning(inspected);
    const dockerHealth = inspected?.State?.Health?.Status;
    if (dockerHealth !== undefined && dockerHealth !== "healthy") {
      return { ok: false, detail: `Docker health is ${dockerHealth}` };
    }
    const commandHealth = await dockerCommand(started.docker, [
      "exec", started.container, "/opt/gitlab/bin/gitlab-healthcheck", "--fail", "--max-time", "10",
    ], { allowFailure: true, timeout: 30_000 });
    if (commandHealth.status !== 0) {
      return { ok: false, detail: cleanString(commandHealth.stderr) ?? "GitLab healthcheck command failed" };
    }
    return fetchHealth(targetUrl, /GitLab|users\/sign_in|sign in/iu, options);
  }, {
    intervalMs: options.healthIntervalMs ?? 5_000,
    sleep: options.sleep,
    timeoutMs: options.healthTimeoutMs ?? definition.timeoutMs,
  });
  return targetUrl;
}

function timestamp(now) {
  const value = now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("clock returned an invalid timestamp");
  return date.toISOString();
}

function validateCreateRequest(request) {
  if (request?.kind !== FACTORY_REQUEST_KIND || request?.action !== "create") {
    throw new Error(`expected a ${FACTORY_REQUEST_KIND} create request`);
  }
  return {
    kind: FACTORY_REQUEST_KIND,
    action: "create",
    taskId: safeTaskId(request.taskId),
    nonce: safeNonce(request.nonce),
    site: safeText(request.site, "site", 50),
  };
}

export async function createWebArenaTaskContainer(rawRequest, options = {}) {
  const request = validateCreateRequest(rawRequest);
  const definition = siteDefinition(request.site, options.env ?? process.env);
  const started = await startContainer(request, definition, options);
  try {
    let targetUrl;
    let targets;
    let oracle;
    if (request.site === "shopping_admin") {
      await waitForShoppingDatabase(started, definition, options);
      await stabilizeShoppingAdminPhp(started, options);
      await configureShoppingAdmin(started);
      targetUrl = await waitForShoppingHealth(started, definition, options);
      targets = { shoppingAdminUrl: targetUrl };
      oracle = { ...MYSQL_ORACLE, container: started.container };
    } else {
      targetUrl = await waitForGitLabHealth(started, definition, options);
      targets = { gitlabUrl: targetUrl };
      oracle = { kind: "gitlab-container", container: started.container };
    }

    return {
      kind: FACTORY_RECEIPT_KIND,
      action: "create",
      ok: true,
      fresh: true,
      resetApplied: true,
      taskId: request.taskId,
      site: request.site,
      nonce: request.nonce,
      leaseId: started.leaseId,
      createdAt: timestamp(options.now ?? Date.now),
      image: definition.image,
      targets,
      oracle,
    };
  } catch (error) {
    try {
      await removeOwnedContainer(started.docker, started.container, { ...request, leaseId: started.leaseId });
    } catch (cleanupError) {
      const first = error instanceof Error ? error.message : String(error);
      const second = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      throw new Error(`${first}; cleanup also failed: ${second}`);
    }
    throw error;
  }
}

function validateDestroyRequest(request) {
  if (request?.kind !== FACTORY_REQUEST_KIND || request?.action !== "destroy") {
    throw new Error(`expected a ${FACTORY_REQUEST_KIND} destroy request`);
  }
  return {
    kind: FACTORY_REQUEST_KIND,
    action: "destroy",
    taskId: safeTaskId(request.taskId),
    nonce: safeNonce(request.nonce),
    leaseId: safeLeaseId(request.leaseId),
  };
}

export async function destroyWebArenaTaskContainer(rawRequest, options = {}) {
  const request = validateDestroyRequest(rawRequest);
  const docker = dockerRunner(options);
  await removeOwnedContainer(docker, request.leaseId, request);
  return {
    kind: FACTORY_RECEIPT_KIND,
    action: "destroy",
    ok: true,
    taskId: request.taskId,
    nonce: request.nonce,
    leaseId: request.leaseId,
    destroyedAt: timestamp(options.now ?? Date.now),
  };
}

export async function handleWebArenaFactoryRequest(request, options = {}) {
  if (request?.action === "create") return createWebArenaTaskContainer(request, options);
  if (request?.action === "destroy") return destroyWebArenaTaskContainer(request, options);
  throw new Error("WebArena factory request action must be create or destroy");
}

export async function readFactoryRequest(input = process.stdin) {
  let raw = "";
  for await (const chunk of input) {
    raw += chunk;
    if (raw.length > 1024 * 1024) throw new Error("WebArena factory request exceeds 1 MiB");
  }
  if (cleanString(raw) === undefined) throw new Error("WebArena factory received empty stdin");
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`WebArena factory stdin is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function runWebArenaFactoryCli(options = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  try {
    const request = await readFactoryRequest(options.stdin ?? process.stdin);
    const handle = options.handleRequest ?? handleWebArenaFactoryRequest;
    const receipt = await handle(request, options);
    stdout.write(`${JSON.stringify(receipt)}\n`);
    return 0;
  } catch (error) {
    stderr.write(`WebArena Docker factory failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runWebArenaFactoryCli();
}
