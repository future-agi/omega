// MCP-Atlas (Scale AI, arXiv 2602.00933): environment lease + evaluation seam
// for the official tool-use benchmark over real MCP servers.
//
// FEASIBILITY VERDICT (verified against primary sources 2026-07-12): the
// official scoring pipeline is EXCLUSIVELY LLM-as-judge claim coverage —
// services/scoring/score_claims.py at scaleapi/mcp-atlas@d01e9b590e931f877bc0
// 1565ab57d191603561f6 judges each GTFA claim as fulfilled (1.0) /
// partially_fulfilled (0.5) / not_fulfilled (0.0) with default judge
// gemini/gemini-3.1-pro-preview and averages against 0.50/0.75 thresholds.
// The reference TRAJECTORY column is documented as post-evaluation
// diagnostics, never scoring. There is NO official deterministic checker, so
// evaluateMcpAtlasTask fails closed with reason "judge-only" rather than
// inventing an unofficial grader. The sandbox provisioner below is real (the
// official single-image sandbox behind a nonce-labelled owned lease) so the
// family can go live the moment an official deterministic path appears.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MCP_ATLAS_FAMILY = "mcp-atlas";
export const MCP_ATLAS_RUNTIME = "mcp-atlas-sandbox-runtime/v1";
export const MCP_ATLAS_CHECK_KIND = "mcp-atlas-check/v1";
export const MCP_ATLAS_ENVIRONMENT_KIND = "mcp-atlas-environment/v1";
export const MCP_ATLAS_SANDBOX_IMAGE = "ghcr.io/scaleapi/mcp-atlas:1.2.6";
export const MCP_ATLAS_SANDBOX_IMAGE_DIGEST =
  "sha256:62f5c3f208bee0790b3399f73203b622c434cd54a0adf946961cfbd81c196289";
export const MCP_ATLAS_MANAGED_LABEL = "omega.tui-sim.mcp-atlas.factory";
export const MCP_ATLAS_MANAGED_LABEL_VALUE = "docker-lease-v1";
export const MCP_ATLAS_NONCE_LABEL = "omega.tui-sim.mcp-atlas.nonce";
export const MCP_ATLAS_TASK_LABEL = "omega.tui-sim.mcp-atlas.task-id";
export const MCP_ATLAS_LEASE_LABEL = "omega.tui-sim.mcp-atlas.lease-id";
export const MCP_ATLAS_BLOCK_CLASS = "judge-only";
export const MCP_ATLAS_BLOCK_REASON =
  "official MCP-Atlas scoring is LLM-as-judge claim coverage " +
  "(services/scoring/score_claims.py, default judge gemini/gemini-3.1-pro-preview); " +
  "the benchmark ships no deterministic checker and TRAJECTORY is diagnostics-only";

const TASK_KEY_PATTERN = /^[a-f0-9]{24}$/u;

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function isMcpAtlasTask(task) {
  return String(task?.family ?? "") === MCP_ATLAS_FAMILY && isRecord(task?.mcpAtlas);
}

function normalizedRun(result) {
  return {
    status: Number.isInteger(result?.status) ? result.status : (result?.error === undefined ? 0 : null),
    signal: result?.signal ?? null,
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
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
  }));
}

function dockerRunner(options) {
  if (typeof options.docker === "function") return options.docker;
  return (args, runOptions = {}) => runDocker(args, { ...options, ...runOptions });
}

function dockerCommand(docker, log, args, options = {}) {
  const run = normalizedRun(docker(args, options));
  log.push({
    command: ["docker", ...args].join(" ").slice(0, 2000),
    status: run.status,
    signal: run.signal,
    error: run.error?.message,
    stderr: run.stderr.slice(-1000),
  });
  if (!options.allowFailure && (run.status !== 0 || run.error !== undefined)) {
    const detail = run.error?.message ?? cleanText(run.stderr) ?? cleanText(run.stdout) ?? `exit ${run.status}`;
    throw new Error(`Docker command failed: ${detail.slice(-2000)}`);
  }
  return run;
}

export function mcpAtlasLeaseLabels({ taskId, nonce, leaseId }) {
  return {
    [MCP_ATLAS_MANAGED_LABEL]: MCP_ATLAS_MANAGED_LABEL_VALUE,
    [MCP_ATLAS_NONCE_LABEL]: nonce,
    [MCP_ATLAS_TASK_LABEL]: taskId,
    [MCP_ATLAS_LEASE_LABEL]: leaseId,
  };
}

export function mcpAtlasContainerName(taskKey, nonce) {
  const slug = String(taskKey).toLowerCase().replace(/[^a-z0-9_.-]+/gu, "-").slice(0, 24) || "task";
  const nonceHash = sha256Hex(String(nonce)).slice(0, 12);
  return `omega-mcpatlas-${slug}-${nonceHash}`;
}

function assertOwnedMcpAtlasContainer(inspected, expected) {
  const labels = inspected?.Config?.Labels ?? {};
  for (const [key, value] of Object.entries(mcpAtlasLeaseLabels(expected))) {
    if (labels[key] !== value) {
      throw new Error(`refusing to touch MCP-Atlas container: label ${key} does not match the lease`);
    }
  }
  const id = cleanText(inspected?.Id);
  if (id === undefined) throw new Error("MCP-Atlas container inspect result has no id");
  return id;
}

function inspectOne(docker, log, target, options = {}) {
  const run = dockerCommand(docker, log, ["inspect", target], { allowFailure: true, timeout: 30_000 });
  if (run.status !== 0 || run.error !== undefined) {
    if (options.allowMissing === true) return undefined;
    const detail = run.error?.message ?? cleanText(run.stderr) ?? `exit ${run.status}`;
    throw new Error(`could not inspect ${target}: ${detail}`);
  }
  const values = JSON.parse(run.stdout);
  if (!Array.isArray(values) || values.length !== 1) {
    throw new Error(`docker inspect did not return exactly one entry for ${target}`);
  }
  return values[0];
}

function imagePinRecord(reference, inspected) {
  const digests = Array.isArray(inspected?.RepoDigests) ? inspected.RepoDigests.map(String) : [];
  const pinnedByDigest = /@sha256:[0-9a-f]{64}$/u.test(reference);
  return {
    reference,
    pinnedBy: pinnedByDigest ? "digest" : "exact-tag",
    digest: pinnedByDigest ? reference : (digests[0] ?? null),
    imageId: cleanText(inspected?.Id) ?? null,
    architecture: cleanText(inspected?.Architecture) ?? null,
  };
}

/**
 * Plan an MCP-Atlas sandbox lease. The official sandbox is ONE image bundling
 * all 36 MCP servers, so provisioning "the servers a task needs" means leasing
 * that image; the task's ENABLED_TOOLS subset is enforced by the harness-side
 * tool exposure, not by starting per-server containers.
 */
export function makeMcpAtlasEnvironmentPlan(task, workspace, options = {}) {
  if (!isMcpAtlasTask(task)) return null;
  const taskKey = cleanText(task.mcpAtlas.taskKey);
  if (taskKey === undefined || !TASK_KEY_PATTERN.test(taskKey)) {
    throw new Error("MCP-Atlas task requires mcpAtlas.taskKey (24-char lowercase hex)");
  }
  const enabledTools = Array.isArray(task.mcpAtlas.enabledTools)
    ? task.mcpAtlas.enabledTools.map(String).filter((name) => name.length > 0)
    : [];
  if (enabledTools.length === 0) throw new Error(`MCP-Atlas task ${taskKey} has no enabledTools`);
  const image = cleanText(task.mcpAtlas.sandbox?.image) ?? MCP_ATLAS_SANDBOX_IMAGE;
  const imageDigest = cleanText(task.mcpAtlas.sandbox?.imageDigest) ?? MCP_ATLAS_SANDBOX_IMAGE_DIGEST;
  if (!/^sha256:[0-9a-f]{64}$/u.test(imageDigest)) {
    throw new Error(`MCP-Atlas sandbox image digest is not pinned: ${imageDigest}`);
  }
  const nonce = cleanText(options.nonce) ?? randomUUID();
  const taskId = cleanText(task.id) ?? `mcp-atlas-${taskKey}`;
  const leaseId = mcpAtlasContainerName(taskKey, nonce);
  // Digest-pinned reference so a retagged 1.2.6 can never be silently leased.
  // Strip an existing digest, then a trailing tag (a colon after the last "/").
  const bare = image.split("@")[0];
  const lastColon = bare.lastIndexOf(":");
  const repository = lastColon > bare.lastIndexOf("/") ? bare.slice(0, lastColon) : bare;
  const imageReference = `${repository}@${imageDigest}`;
  return {
    kind: MCP_ATLAS_ENVIRONMENT_KIND,
    runtime: MCP_ATLAS_RUNTIME,
    taskId,
    taskKey,
    nonce,
    leaseId,
    labels: mcpAtlasLeaseLabels({ taskId, nonce, leaseId }),
    image: imageReference,
    imageTag: image,
    enabledTools,
    classification: isRecord(task.classification) ? { ...task.classification } : {
      runnable: false,
      class: MCP_ATLAS_BLOCK_CLASS,
      reason: MCP_ATLAS_BLOCK_REASON,
    },
    paths: { workspace: resolve(workspace) },
  };
}

function leaseRunArgs(plan, options = {}) {
  const args = ["run", "--detach", "--name", plan.leaseId];
  for (const [key, value] of Object.entries(plan.labels)) args.push("--label", `${key}=${value}`);
  args.push("--pids-limit", "4096");
  // The sandbox proxies real MCP servers (fetch, github, whois, ...) so the
  // lease needs egress; the model sandbox itself stays network-isolated.
  args.push("--network", "bridge");
  if (cleanText(options.memory) !== undefined) args.push("--memory", String(options.memory));
  // API keys for the 11 key-gated servers travel as --env KEY (value read from
  // the docker client's process env), never as literals in the command log.
  for (const key of Array.isArray(options.envPassthrough) ? options.envPassthrough : []) {
    if (/^[A-Z][A-Z0-9_]*$/u.test(String(key))) args.push("--env", String(key));
  }
  // No entrypoint override: the official image starts its own MCP sandbox
  // supervisor (README: docker pull ghcr.io/scaleapi/mcp-atlas:1.2.6).
  args.push(plan.image);
  return args;
}

/**
 * Provision the official MCP-Atlas sandbox behind an owned, nonce-labelled
 * lease. Mirrors provisionTerminalBenchEnvironment's contract: always returns
 * a context with status "ready" | "failed" | "dry-run" | "blocked".
 *
 * NOTE: with zero class-(a) tasks (see MCP_ATLAS_BLOCK_REASON) no graded run
 * should reach this in anger today; it exists so the wiring is real, testable,
 * and ready if Scale ships an official deterministic checker.
 */
export function provisionMcpAtlasEnvironment(task, workspace, options = {}) {
  if (!isMcpAtlasTask(task)) return null;
  const commandLog = [];
  let plan;
  try {
    plan = makeMcpAtlasEnvironmentPlan(task, workspace, options);
  } catch (error) {
    return {
      kind: MCP_ATLAS_ENVIRONMENT_KIND,
      runtime: MCP_ATLAS_RUNTIME,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      commandLog,
    };
  }
  const context = {
    ...plan,
    status: options.dryRun === true ? "dry-run" : "provisioning",
    commandLog,
    createdAt: new Date().toISOString(),
  };
  if (options.dryRun === true) return context;
  if (plan.classification?.runnable !== true && options.allowBlockedProvision !== true) {
    // Grading can never pass (judge-only), so leasing a multi-gigabyte sandbox
    // for a graded run would be pure waste; opt in explicitly for exploration.
    context.status = "blocked";
    context.error = `refusing to provision a non-runnable MCP-Atlas task (${plan.classification?.class ?? "not-runnable"}): ${plan.classification?.reason ?? MCP_ATLAS_BLOCK_REASON}`;
    return context;
  }

  const docker = dockerRunner(options);
  try {
    let inspectedImage = inspectOne(docker, commandLog, plan.image, { allowMissing: true });
    if (inspectedImage === undefined) {
      if (options.pull !== true) {
        throw new Error(`MCP-Atlas sandbox image is not available locally (set options.pull to fetch): ${plan.image}`);
      }
      dockerCommand(docker, commandLog, ["pull", plan.image], { timeout: 45 * 60_000 });
      inspectedImage = inspectOne(docker, commandLog, plan.image);
    }
    dockerCommand(docker, commandLog, leaseRunArgs(plan, options), { timeout: 5 * 60_000 });
    const expected = { taskId: plan.taskId, nonce: plan.nonce, leaseId: plan.leaseId };
    let healthy = false;
    let detail = "not started";
    for (let attempt = 0; attempt < (options.healthAttempts ?? 10); attempt += 1) {
      const inspected = inspectOne(docker, commandLog, plan.leaseId, { allowMissing: true });
      if (inspected !== undefined && inspected?.State?.Running === true) {
        assertOwnedMcpAtlasContainer(inspected, expected);
        context.lease = {
          leaseId: plan.leaseId,
          nonce: plan.nonce,
          containerId: cleanText(inspected.Id),
          createdAt: cleanText(inspected.Created) ?? context.createdAt,
        };
        healthy = true;
        break;
      }
      detail = inspected === undefined ? "container missing" : `state ${inspected?.State?.Status}`;
      spawnSync("sleep", ["1"]);
    }
    if (!healthy) throw new Error(`MCP-Atlas sandbox lease did not pass its health gate: ${detail}`);

    context.image = imagePinRecord(plan.image, inspectedImage);
    context.status = "ready";
    return context;
  } catch (error) {
    try {
      destroyMcpAtlasEnvironment({ ...context, lease: context.lease ?? { leaseId: plan.leaseId, nonce: plan.nonce } }, options);
    } catch {
      // The failure below is the actionable signal; destruction is best-effort.
    }
    context.status = "failed";
    context.error = error instanceof Error ? error.message : String(error);
    return context;
  }
}

/**
 * Official deterministic check for an MCP-Atlas task. None exists: the only
 * official scorer is LLM-as-judge claim coverage, which the corpus program
 * disqualifies for local deterministic grading. This evaluator therefore
 * FAILS CLOSED — deterministically, with the precise unmet requirement — and
 * never simulates a pass. Reference material (GTFA claims, trajectory) is
 * never read into the result.
 */
export function evaluateMcpAtlasTask(task, context, options = {}) {
  if (!isMcpAtlasTask(task)) return undefined;
  void options;
  const claimCount = Number.isInteger(task.mcpAtlas?.claimCount) ? task.mcpAtlas.claimCount : null;
  const toolCallCount = Number.isInteger(task.mcpAtlas?.toolCallCount) ? task.mcpAtlas.toolCallCount : null;
  return {
    kind: MCP_ATLAS_CHECK_KIND,
    required: true,
    pass: false,
    blocked: true,
    blockedClass: MCP_ATLAS_BLOCK_CLASS,
    error: `MCP-Atlas ships no official deterministic checker: ${MCP_ATLAS_BLOCK_REASON}`,
    evidence: {
      referenceValuesRedacted: true,
      classification: MCP_ATLAS_BLOCK_CLASS,
      officialScorer: "services/scoring/score_claims.py",
      officialScorerCommit: "d01e9b590e931f877bc01565ab57d191603561f6",
      officialJudgeModelDefault: "gemini/gemini-3.1-pro-preview",
      claimCount,
      toolCallCount,
      environmentStatus: context?.status ?? null,
    },
    source: "mcp-atlas official scoring pipeline (judge-only; deterministic grading unavailable)",
  };
}

export function destroyMcpAtlasEnvironment(context, options = {}) {
  if (context === null || context === undefined) return { ok: true, skipped: true };
  const leaseId = cleanText(context.lease?.leaseId) ?? cleanText(context.leaseId);
  if (leaseId === undefined) return { ok: true, skipped: true };
  const docker = dockerRunner(options);
  const log = [];
  try {
    const inspected = inspectOne(docker, log, leaseId, { allowMissing: true });
    if (inspected === undefined) return { ok: true, missing: true, leaseId };
    const id = assertOwnedMcpAtlasContainer(inspected, {
      taskId: context.taskId,
      nonce: context.nonce ?? context.lease?.nonce,
      leaseId,
    });
    dockerCommand(docker, log, ["rm", "--force", id]);
    const remaining = inspectOne(docker, log, id, { allowMissing: true });
    if (remaining !== undefined) throw new Error(`Docker reported removal but lease container ${id} still exists`);
    return { ok: true, leaseId, destroyedAt: new Date().toISOString() };
  } catch (error) {
    return { ok: false, leaseId, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Public projection: never carries GTFA claims, trajectory, or env values. */
export function publicMcpAtlasReceipt(context) {
  if (context === null || context === undefined) return undefined;
  return {
    kind: "omega-tui-sim-mcp-atlas-lease-attestation/v1",
    runtime: MCP_ATLAS_RUNTIME,
    taskId: context.taskId ?? null,
    taskKey: context.taskKey ?? null,
    leaseId: context.lease?.leaseId ?? context.leaseId ?? null,
    image: context.image?.digest ?? context.image?.reference ?? context.image ?? null,
    imagePinnedBy: context.image?.pinnedBy ?? null,
    enabledToolCount: Array.isArray(context.enabledTools) ? context.enabledTools.length : null,
    classification: context.classification?.class ?? null,
    createdAt: context.lease?.createdAt ?? context.createdAt ?? null,
    status: context.status ?? null,
  };
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const provision = args.includes("--provision");
  const keep = args.includes("--keep");
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const [taskPath, workspace] = positional;
  if (taskPath === undefined || workspace === undefined) {
    console.error("usage: node mcp-atlas-environment.mjs <taskRecord.json> <workspace> [--provision] [--keep]");
    process.exit(2);
  }
  const task = JSON.parse(readFileSync(resolve(taskPath), "utf8"));
  const context = provisionMcpAtlasEnvironment(task, workspace, {
    dryRun: !provision,
    allowBlockedProvision: provision,
    pull: provision,
  });
  const output = {
    environment: publicMcpAtlasReceipt(context),
    status: context?.status,
    error: context?.error,
    evaluation: evaluateMcpAtlasTask(task, context),
  };
  if (provision && !keep) output.cleanup = destroyMcpAtlasEnvironment(context);
  console.log(JSON.stringify(output, null, 2));
  if (context?.status === "failed") process.exitCode = 1;
}
