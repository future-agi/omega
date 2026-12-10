import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const WEBARENA_FACTORY_ENV = "TUI_SIM_WEBARENA_TASK_FACTORY";
export const WEBARENA_RECEIPT_KIND = "omega-tui-sim-webarena-reset-receipt/v1";
export const WEBARENA_NONCE_LABEL = "omega.tui-sim.webarena.nonce";
export const WEBARENA_TASK_LABEL = "omega.tui-sim.webarena.task-id";
export const BUILTIN_WEBARENA_FACTORY = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "webarena-docker-factory.mjs",
);

function cleanString(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function safeTaskId(value) {
  const taskId = cleanString(value);
  if (taskId === undefined || taskId.length > 200 || /[\0\r\n]/.test(taskId)) {
    throw new Error("WebArena reset requires a valid task id");
  }
  return taskId;
}

export function parseWebArenaFactoryArgv(env = process.env) {
  const raw = cleanString(env[WEBARENA_FACTORY_ENV]);
  if (raw === undefined) {
    return [process.execPath, BUILTIN_WEBARENA_FACTORY];
  }
  let argv;
  if (raw.startsWith("[")) {
    try {
      argv = JSON.parse(raw);
    } catch (error) {
      throw new Error(`${WEBARENA_FACTORY_ENV} must be a JSON argv array: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    argv = [raw];
  }
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    throw new Error(`${WEBARENA_FACTORY_ENV} must name an executable or contain a non-empty JSON string array`);
  }
  return argv;
}

function runFactory(argv, request, options = {}) {
  const defaultTimeout = request?.action === "create" && request?.site === "gitlab"
    ? 40 * 60_000
    : 20 * 60_000;
  const run = (options.spawn ?? spawnSync)(argv[0], argv.slice(1), {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: `${JSON.stringify(request)}\n`,
    encoding: "utf8",
    timeout: options.timeout ?? defaultTimeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (run.status !== 0 || run.error !== undefined) {
    const detail = run.error?.message ?? (String(run.stderr || run.stdout || "").trim().slice(-2000) || `exit ${run.status}`);
    throw new Error(`WebArena task factory failed: ${detail}`);
  }
  const line = String(run.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
  if (line === undefined) throw new Error("WebArena task factory returned no receipt");
  try {
    return JSON.parse(line);
  } catch (error) {
    throw new Error(`WebArena task factory returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseTargetUrl(value, name) {
  const text = cleanString(value);
  if (text === undefined) return undefined;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`WebArena factory receipt has an invalid ${name}`);
  }
  if (!/^https?:$/.test(url.protocol) || url.username.length > 0 || url.password.length > 0) {
    throw new Error(`WebArena factory receipt ${name} must be a credential-free HTTP(S) URL`);
  }
  url.hash = "";
  return url.toString();
}

function inspectContainer(container, options = {}) {
  const run = (options.spawn ?? spawnSync)("docker", ["inspect", container], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (run.status !== 0 || run.error !== undefined) {
    const detail = run.error?.message ?? (String(run.stderr || run.stdout || "").trim().slice(-1000) || `exit ${run.status}`);
    throw new Error(`could not attest WebArena task container ${container}: ${detail}`);
  }
  let values;
  try {
    values = JSON.parse(String(run.stdout ?? ""));
  } catch (error) {
    throw new Error(`docker inspect returned invalid JSON for WebArena task container: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(values) || values.length !== 1) throw new Error("Docker did not return exactly one WebArena task container");
  return values[0];
}

export function validateWebArenaResetReceipt(receipt, expected, options = {}) {
  const taskId = safeTaskId(expected.taskId);
  const startedAtMs = Number(expected.startedAtMs);
  if (
    receipt?.kind !== WEBARENA_RECEIPT_KIND ||
    receipt?.action !== "create" ||
    receipt?.ok !== true ||
    receipt?.fresh !== true ||
    receipt?.resetApplied !== true ||
    receipt?.taskId !== taskId ||
    receipt?.nonce !== expected.nonce
  ) {
    throw new Error("WebArena task factory did not attest a fresh, nonce-bound reset for the selected task");
  }
  const leaseId = cleanString(receipt.leaseId);
  const container = cleanString(receipt?.oracle?.container);
  const image = cleanString(receipt.image);
  if (leaseId === undefined || container === undefined) {
    throw new Error("WebArena reset receipt must include leaseId and oracle.container");
  }
  if (image === undefined || !/@sha256:[0-9a-f]{64}$/u.test(image)) {
    throw new Error("WebArena reset receipt must include an immutable image digest");
  }
  const createdAtMs = Date.parse(String(receipt.createdAt ?? ""));
  if (!Number.isFinite(createdAtMs) || !Number.isFinite(startedAtMs) || createdAtMs < startedAtMs - 2000) {
    throw new Error("WebArena reset receipt predates the per-task factory request");
  }
  const targets = {
    shoppingAdminUrl: parseTargetUrl(receipt?.targets?.shoppingAdminUrl, "targets.shoppingAdminUrl"),
    shoppingUrl: parseTargetUrl(receipt?.targets?.shoppingUrl, "targets.shoppingUrl"),
    gitlabUrl: parseTargetUrl(receipt?.targets?.gitlabUrl, "targets.gitlabUrl"),
  };
  const site = expected.site;
  const targetUrl = site === "shopping_admin"
    ? targets.shoppingAdminUrl
    : site === "shopping"
      ? targets.shoppingUrl
      : site === "gitlab"
        ? targets.gitlabUrl
        : undefined;
  if (!["shopping_admin", "shopping", "gitlab"].includes(site)) {
    throw new Error(`WebArena reset receipt uses unsupported site ${String(site)}`);
  }
  if (targetUrl === undefined) throw new Error(`WebArena reset receipt does not provide a target URL for ${site}`);

  const inspected = (options.inspect ?? inspectContainer)(container, options);
  const dockerCreatedAtMs = Date.parse(String(inspected?.Created ?? ""));
  const labels = inspected?.Config?.Labels ?? {};
  if (
    inspected?.State?.Running !== true ||
    !Number.isFinite(dockerCreatedAtMs) ||
    dockerCreatedAtMs < startedAtMs - 2000 ||
    labels[WEBARENA_NONCE_LABEL] !== expected.nonce ||
    labels[WEBARENA_TASK_LABEL] !== taskId
  ) {
    throw new Error("WebArena Docker attestation does not prove a running per-task container with matching nonce and task labels");
  }
  const oracleKind = cleanString(receipt?.oracle?.kind)
    ?? (site === "gitlab" ? "gitlab-container" : "mysql");
  let oracle;
  if (site === "gitlab") {
    if (oracleKind !== "gitlab-container") {
      throw new Error("WebArena GitLab reset receipt must provide a gitlab-container oracle");
    }
    oracle = { kind: oracleKind, container };
  } else {
    if (oracleKind !== "mysql") {
      throw new Error(`WebArena ${site} reset receipt must provide a mysql oracle`);
    }
    const database = cleanString(receipt?.oracle?.database) ?? "magentodb";
    const username = cleanString(receipt?.oracle?.username) ?? "magentouser";
    const password = cleanString(receipt?.oracle?.password);
    if (password === undefined) throw new Error("WebArena reset receipt must provide host-only oracle database credentials");
    oracle = { kind: oracleKind, container, database, username, password };
  }
  return {
    kind: "omega-tui-sim-webarena-task-lease/v1",
    taskId,
    site,
    nonce: expected.nonce,
    leaseId,
    createdAt: new Date(createdAtMs).toISOString(),
    docker: {
      id: cleanString(inspected.Id),
      container,
      createdAt: new Date(dockerCreatedAtMs).toISOString(),
    },
    targets,
    targetUrl,
    image,
    oracle,
    factoryArgv: expected.factoryArgv,
    receipt,
  };
}

export function createWebArenaTaskLease({ task, site, privateDir, env = process.env, ...options }) {
  const taskId = safeTaskId(task?.id);
  const factoryArgv = parseWebArenaFactoryArgv(env);
  const nonce = randomUUID();
  const startedAtMs = Date.now();
  const request = {
    kind: "omega-tui-sim-webarena-factory-request/v1",
    action: "create",
    taskId,
    site,
    requireReset: task?.require_reset !== false,
    nonce,
  };
  const receipt = runFactory(factoryArgv, request, { ...options, env });
  const lease = validateWebArenaResetReceipt(receipt, { taskId, site, nonce, startedAtMs, factoryArgv }, options);
  const receiptPath = resolve(privateDir, "webarena-reset-receipt.json");
  mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
  writeFileSync(receiptPath, `${JSON.stringify({ request, receipt, docker: lease.docker }, null, 2)}\n`, { mode: 0o600 });
  return { ...lease, receiptPath };
}

export function stopWebArenaTaskLease(lease, options = {}) {
  if (lease === null || lease === undefined) return { ok: true, skipped: true };
  try {
    const receipt = runFactory(lease.factoryArgv, {
      kind: "omega-tui-sim-webarena-factory-request/v1",
      action: "destroy",
      taskId: lease.taskId,
      leaseId: lease.leaseId,
      nonce: lease.nonce,
    }, options);
    if (
      receipt?.kind !== WEBARENA_RECEIPT_KIND ||
      receipt?.action !== "destroy" ||
      receipt?.ok !== true ||
      receipt?.taskId !== lease.taskId ||
      receipt?.nonce !== lease.nonce
    ) {
      throw new Error("WebArena task factory returned an invalid cleanup receipt");
    }
    return { ok: true, receipt };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function publicWebArenaLeaseReceipt(lease) {
  if (lease === null || lease === undefined) return undefined;
  return {
    kind: "omega-tui-sim-webarena-reset-attestation/v1",
    taskId: lease.taskId,
    site: lease.site,
    leaseId: lease.leaseId,
    fresh: true,
    resetApplied: true,
    createdAt: lease.createdAt,
    containerCreatedAt: lease.docker.createdAt,
    targetOrigin: new URL(lease.targetUrl).origin,
    image: lease.image,
  };
}
