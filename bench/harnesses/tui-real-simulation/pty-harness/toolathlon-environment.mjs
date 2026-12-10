// Toolathlon (hkust-nlp/Toolathlon, ICLR 2026): provision the fully-local task
// workspace with the official preprocess script and grade with the official
// per-task deterministic state checker (tasks/finalpool/<task>/evaluation/main.py,
// pass iff exit code 0 — the same contract utils/evaluation/evaluator.py uses).
// One concern: Toolathlon task material + workspace lease + official evaluation.
//
// Feasibility model (see INTEGRATION-toolathlon.md): only "local-pure" tasks
// (workspace-only MCP servers) are provisionable directly by this harness. Tasks
// needing the local docker service stack (canvas/poste/woocommerce/k8s), external
// SaaS accounts, or live-web MCP servers fail provisioning loudly with the precise
// unmet requirement — never a simulated pass.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TOOLATHLON_FAMILY = "toolathlon";
export const TOOLATHLON_DATASET = "hkust-nlp/Toolathlon";
export const TOOLATHLON_RUNTIME = "toolathlon-task-runtime/v1";
export const TOOLATHLON_STATE_CHECK_KIND = "toolathlon-state-check/v1";
export const TOOLATHLON_ENVIRONMENT_KIND = "toolathlon-environment/v1";
export const TOOLATHLON_GOLD_CHECK_KIND = "toolathlon-gold-check/v1";
export const TOOLATHLON_ROOT_ENV = "TUI_SIM_TOOLATHLON_ROOT";
export const TOOLATHLON_GOLD_ENV = "TUI_SIM_TOOLATHLON_GOLD";
export const TOOLATHLON_UV_ENV = "TUI_SIM_TOOLATHLON_UV";
export const TOOLATHLON_TASK_ROOT = "tasks/finalpool";
export const TOOLATHLON_LEASE_MANIFEST_KIND = "toolathlon-workspace-lease/v1";

const TASK_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,80}$/u;
const EVALUATION_TIMEOUT_MS = 10 * 60_000;
const PREPROCESS_TIMEOUT_MS = 10 * 60_000;

// MCP-server feasibility classes, derived from configs/mcp_servers/*.yaml and
// global_preparation/how2register_accounts.md at the locked commit.
export const TOOLATHLON_SERVER_CLASSES = Object.freeze({
  // Workspace-only stdio servers: no external account, no live-web data source.
  localPure: Object.freeze([
    "filesystem", "terminal", "excel", "pdf-tools", "word", "pptx",
    "memory", "git", "time", "howtocook",
  ]),
  // Served by the repo's local docker deployment (deploy_containers.sh):
  // canvas LMS, poste mail ("emails"), woocommerce/wordpress, kubernetes cluster.
  localDocker: Object.freeze(["canvas", "emails", "woocommerce", "k8s"]),
  // Require registered external accounts / API keys (token_key_session.py).
  externalSaas: Object.freeze([
    "google-cloud", "google_calendar", "google_forms", "google_map", "google_sheet",
    "github", "wandb", "notion", "snowflake", "huggingface", "youtube", "web_search",
  ]),
  // Keyless but hit the live public internet (non-hermetic, drift-prone).
  liveWeb: Object.freeze([
    "fetch", "playwright_with_chunk", "scholarly", "arxiv_local", "arxiv-latex",
    "yahoo-finance", "rail_12306", "youtube-transcript",
  ]),
});

const here = resolve(fileURLToPath(import.meta.url), "..");
// pty-harness -> tui-real-simulation -> programs -> docs -> omega checkout root.
const OMEGA_ROOT = resolve(here, "..", "..", "..", "..");
const DEFAULT_REPO_ROOT = resolve(OMEGA_ROOT, "research", "repos", "toolathlon");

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

export function isToolathlonTask(task) {
  return String(task?.family ?? "") === TOOLATHLON_FAMILY && isRecord(task?.toolathlon);
}

/**
 * Classify a task's MCP-server needs into the feasibility taxonomy:
 * (a) fully-local deterministic  -> "local-pure" (runnable now) or
 *                                   "local-docker" (needs the repo's local docker stack)
 * (b) external dependency        -> "external-saas" or "live-web"
 * (c) LLM judge                  -> does not occur: every Toolathlon checker is a
 *                                   deterministic script (verified across all 108).
 * Precedence: any SaaS server taints the task before live-web, which taints it
 * before local-docker; only a task whose every server is local-pure is "local-pure".
 */
export function classifyToolathlonServers(servers) {
  const list = Array.isArray(servers) ? servers.map((item) => String(item)) : [];
  const classes = TOOLATHLON_SERVER_CLASSES;
  const known = new Set([
    ...classes.localPure, ...classes.localDocker, ...classes.externalSaas, ...classes.liveWeb,
  ]);
  const unknown = list.filter((name) => !known.has(name));
  if (unknown.length > 0) throw new Error(`unknown Toolathlon MCP servers: ${unknown.join(", ")}`);
  const saas = list.filter((name) => classes.externalSaas.includes(name));
  const web = list.filter((name) => classes.liveWeb.includes(name));
  const docker = list.filter((name) => classes.localDocker.includes(name));
  const classification = saas.length > 0
    ? "external-saas"
    : web.length > 0
      ? "live-web"
      : docker.length > 0
        ? "local-docker"
        : "local-pure";
  return {
    classification,
    feasibilityClass: classification === "local-pure" || classification === "local-docker" ? "a" : "b",
    saasServers: saas,
    liveWebServers: web,
    dockerServices: docker,
  };
}

/** The precise unmet requirement for every non-runnable classification. */
export function toolathlonUnmetRequirement(classified) {
  switch (classified.classification) {
    case "local-pure":
      return undefined;
    case "local-docker":
      return `requires the Toolathlon local docker service stack (${classified.dockerServices.join(", ")}) deployed via global_preparation/deploy_containers.sh + configs/token_key_session.py; this harness does not provision that stack`;
    case "external-saas":
      return `requires registered external SaaS accounts/API keys for MCP servers: ${classified.saasServers.join(", ")}`;
    case "live-web":
      return `requires live public-internet MCP servers (${classified.liveWebServers.join(", ")}); non-hermetic data sources make grading non-deterministic here`;
    default:
      throw new Error(`unknown Toolathlon classification: ${String(classified.classification)}`);
  }
}

function listFilesRecursive(root, prefix = "") {
  const out = [];
  for (const name of readdirSync(root).sort()) {
    if (name === "__pycache__" || name === ".DS_Store") continue;
    const path = resolve(root, name);
    const relative = prefix.length > 0 ? `${prefix}/${name}` : name;
    if (statSync(path).isDirectory()) out.push(...listFilesRecursive(path, relative));
    else out.push(relative);
  }
  return out;
}

/**
 * Content identity covers exactly the grading-material inputs: the model-visible
 * task prompt (docs/task.md), the task contract (task_config.json), and the
 * official deterministic checker (evaluation/**). groundtruth_workspace/,
 * initial_workspace/, preprocess/, and token_key_session.py are excluded so the
 * hash can be published without fingerprinting reference-answer material.
 */
export function readToolathlonTaskMaterial(taskDir) {
  const dir = resolve(taskDir);
  const taskName = basename(dir);
  if (!TASK_NAME_PATTERN.test(taskName)) throw new Error(`invalid Toolathlon task name: ${taskName}`);
  const taskMdPath = resolve(dir, "docs", "task.md");
  const configPath = resolve(dir, "task_config.json");
  const evaluationDir = resolve(dir, "evaluation");
  if (!existsSync(taskMdPath) || !existsSync(configPath) || !existsSync(evaluationDir)) {
    throw new Error(`Toolathlon task directory is incomplete (docs/task.md, task_config.json, evaluation/ required): ${dir}`);
  }
  const taskText = readFileSync(taskMdPath, "utf8");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (!Array.isArray(config.needed_mcp_servers)) {
    throw new Error(`Toolathlon task_config.json has no needed_mcp_servers array: ${taskName}`);
  }
  const evaluationFiles = listFilesRecursive(evaluationDir).map((path) => `evaluation/${path}`);
  if (!evaluationFiles.includes("evaluation/main.py")) {
    throw new Error(`Toolathlon task has no evaluation/main.py: ${dir}`);
  }
  const manifest = ["docs/task.md", "task_config.json", ...evaluationFiles]
    .map((path) => `${path}\n${sha256Hex(readFileSync(resolve(dir, path)))}\n`)
    .join("");
  const classified = classifyToolathlonServers(config.needed_mcp_servers);
  return {
    taskName,
    taskDir: dir,
    taskText,
    neededMcpServers: config.needed_mcp_servers.map(String),
    neededLocalTools: Array.isArray(config.needed_local_tools) ? config.needed_local_tools.map(String) : [],
    meta: isRecord(config.meta) ? config.meta : {},
    classified,
    evaluationFiles,
    hasPreprocess: existsSync(resolve(dir, "preprocess", "main.py")),
    hasGroundtruth: existsSync(resolve(dir, "groundtruth_workspace")),
    hasInitialWorkspace: existsSync(resolve(dir, "initial_workspace")),
    contentSha256: sha256Hex(manifest),
  };
}

export function resolveToolathlonRepoRoot(env = process.env) {
  return resolve(cleanText(env[TOOLATHLON_ROOT_ENV]) ?? DEFAULT_REPO_ROOT);
}

export function resolveToolathlonTaskDir(task, env = process.env) {
  const taskName = cleanText(task?.toolathlon?.taskName);
  if (taskName === undefined || !TASK_NAME_PATTERN.test(taskName)) {
    throw new Error("Toolathlon task requires toolathlon.taskName");
  }
  const dir = resolve(resolveToolathlonRepoRoot(env), TOOLATHLON_TASK_ROOT, taskName);
  if (!existsSync(dir)) throw new Error(`Toolathlon task directory does not exist: ${dir}`);
  return dir;
}

function resolveUvBin(options = {}) {
  const env = options.env ?? process.env;
  const configured = cleanText(options.uvBin) ?? cleanText(env[TOOLATHLON_UV_ENV]);
  if (configured !== undefined) return configured;
  const standalone = resolve(homedir(), ".local", "bin", "uv");
  return existsSync(standalone) ? standalone : "uv";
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

function processRunner(options) {
  if (typeof options.runProcess === "function") return options.runProcess;
  return (bin, args, runOptions = {}) => normalizedRun(spawnSync(bin, args, {
    encoding: "utf8",
    cwd: runOptions.cwd,
    env: runOptions.env,
    timeout: runOptions.timeout ?? EVALUATION_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  }));
}

/**
 * Convert a repo-relative entrypoint path to the dotted module path, exactly as
 * the official harness's utils.general.helper.path_to_module does: strip a `.py`
 * suffix, split on path separators, drop `.` segments, and join with `.`. So
 * `tasks/finalpool/<task>/evaluation/main.py` becomes
 * `tasks.finalpool.<task>.evaluation.main`. This is what makes relative imports
 * inside the checker (`from .check_local import ...`) resolve — the module has a
 * known parent package, which script-mode execution never gives it.
 */
export function toolathlonModulePath(scriptRelPath) {
  const noSuffix = scriptRelPath.replace(/\.py$/u, "");
  const parts = noSuffix.split(/[\\/]/u).filter((part) => part.length > 0 && part !== ".");
  return parts.join(".");
}

/**
 * Run one official Toolathlon python entrypoint through the repo's pinned uv
 * environment (requires-python ==3.12.11, uv.lock frozen), from the repo root
 * with PYTHONPATH set so `utils.*`/`configs.*` imports resolve exactly as the
 * official harness runs them. The entrypoint is invoked in MODULE mode
 * (`python -m tasks.finalpool.<task>.evaluation.main`) — identical to the
 * official harness's `uv run -m {path_to_module(...)}` (task_config.py:104) —
 * because 46/108 checkers use relative imports (`from .check_local import ...`)
 * that only resolve when the entrypoint runs as a package submodule, not as a
 * loose script.
 */
function runOfficialPython(repoRoot, scriptRelPath, args, options = {}, log = []) {
  const run = processRunner(options);
  const uvBin = resolveUvBin(options);
  const moduleName = toolathlonModulePath(scriptRelPath);
  const commandArgs = ["run", "--frozen", "python", "-m", moduleName, ...args];
  const result = normalizedRun(run(uvBin, commandArgs, {
    cwd: repoRoot,
    timeout: options.timeout ?? EVALUATION_TIMEOUT_MS,
    env: {
      ...(options.env ?? process.env),
      PYTHONPATH: repoRoot,
      UV_PYTHON_PREFERENCE: "only-managed",
      PATH: `${resolve(homedir(), ".local", "bin")}:${(options.env ?? process.env).PATH ?? ""}`,
    },
  }));
  log.push({
    command: [uvBin, ...commandArgs].join(" ").slice(0, 2000),
    status: result.status,
    signal: result.signal,
    error: result.error?.message,
    stderr: result.stderr.slice(-1000),
  });
  return result;
}

/**
 * The official runtime materializes configs/global_configs.py from its example
 * before anything imports utils.general.helper. The local-eval path only reads
 * podman_or_docker/proxy defaults, so the example content (placeholder keys) is
 * exactly what the checkout needs; we never write real credentials.
 */
export function ensureToolathlonGlobalConfigs(repoRoot) {
  const target = resolve(repoRoot, "configs", "global_configs.py");
  if (existsSync(target)) return { path: target, created: false };
  const example = resolve(repoRoot, "configs", "global_configs_example.py");
  if (!existsSync(example)) throw new Error(`Toolathlon checkout is missing configs/global_configs_example.py: ${repoRoot}`);
  // Write-then-rename, because this is the ONE file in the flow that lives in a
  // checkout shared by every task rather than in a per-task workspace, and the
  // `existsSync` above is a check-then-act. Concurrently, two tasks both see it
  // missing and both write; a plain `writeFileSync` lets the loser import a
  // half-written `global_configs.py`, and `utils.general.helper` imports it
  // before anything else runs. The rename is atomic, so a reader sees either the
  // old absence or the complete file. The temp name carries pid and a uuid so
  // two writers cannot collide on it either.
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, readFileSync(example));
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    if (!existsSync(target)) throw error;
  }
  return { path: target, created: true };
}

export function toolathlonLeaseId(taskName, nonce) {
  const slug = taskName.toLowerCase().replace(/[^a-z0-9_.-]+/gu, "-").slice(0, 32) || "task";
  return `omega-toolathlon-${slug}-${sha256Hex(taskName).slice(0, 8)}-${sha256Hex(nonce).slice(0, 12)}`;
}

function leaseManifestPath(leaseDir) {
  return resolve(leaseDir, "manifest.json");
}

function assertOwnedToolathlonLease(context) {
  const leaseDir = cleanText(context?.paths?.leaseDir);
  if (leaseDir === undefined) throw new Error("Toolathlon context has no lease directory");
  const manifestPath = leaseManifestPath(leaseDir);
  if (!existsSync(manifestPath)) throw new Error(`Toolathlon lease manifest is missing: ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  for (const [key, expected] of Object.entries({
    kind: TOOLATHLON_LEASE_MANIFEST_KIND,
    nonce: context.nonce,
    leaseId: context.leaseId,
    taskId: context.taskId,
    workspace: context.paths.workspace,
  })) {
    if (manifest[key] !== expected) {
      throw new Error(`refusing to touch Toolathlon lease: manifest ${key} does not match the lease`);
    }
  }
  return manifest;
}

export function makeToolathlonEnvironmentPlan(task, workspace, options = {}) {
  if (!isToolathlonTask(task)) return null;
  const env = options.env ?? process.env;
  const repoRoot = resolveToolathlonRepoRoot(env);
  const taskDir = options.taskDir ?? resolveToolathlonTaskDir(task, env);
  const material = readToolathlonTaskMaterial(taskDir);
  const lockedSha = cleanText(task.toolathlon.contentSha256 ?? task.evaluator?.contentSha256);
  if (lockedSha !== undefined && lockedSha !== material.contentSha256) {
    throw new Error(`Toolathlon task material drifted from its locked content hash: ${material.taskName}`);
  }
  if (material.classified.classification !== "local-pure") {
    throw new Error(`Toolathlon task ${material.taskName} is not provisionable here: ${toolathlonUnmetRequirement(material.classified)}`);
  }
  const nonce = cleanText(options.nonce) ?? randomUUID();
  const taskId = cleanText(task.id) ?? `toolathlon-${material.taskName}`;
  const leaseId = toolathlonLeaseId(material.taskName, nonce);
  const workspacePath = resolve(workspace);
  return {
    kind: TOOLATHLON_ENVIRONMENT_KIND,
    dataset: TOOLATHLON_DATASET,
    taskId,
    taskName: material.taskName,
    nonce,
    leaseId,
    classification: material.classified.classification,
    material: {
      contentSha256: material.contentSha256,
      neededMcpServers: material.neededMcpServers,
      hasPreprocess: material.hasPreprocess,
      hasGroundtruth: material.hasGroundtruth,
      evaluationFileCount: material.evaluationFiles.length,
    },
    paths: {
      repoRoot,
      taskDir: material.taskDir,
      workspace: workspacePath,
      // Operator-side lease state lives OUTSIDE the agent-visible workspace so
      // the model can neither read nor forge it.
      leaseDir: `${workspacePath}.toolathlon-lease`,
      groundtruthDir: resolve(material.taskDir, "groundtruth_workspace"),
      evaluationScript: `${TOOLATHLON_TASK_ROOT}/${material.taskName}/evaluation/main.py`,
      preprocessScript: material.hasPreprocess ? `${TOOLATHLON_TASK_ROOT}/${material.taskName}/preprocess/main.py` : null,
    },
  };
}

/**
 * Provision a local-pure Toolathlon lease: seed the workspace from the task's
 * initial_workspace, then run the OFFICIAL preprocess entrypoint against it.
 * Mirrors provisionTerminalBenchEnvironment's contract: always returns a
 * context with status "ready" | "failed" | "dry-run".
 */
export function provisionToolathlonEnvironment(task, workspace, options = {}) {
  if (!isToolathlonTask(task)) return null;
  const commandLog = [];
  let plan;
  try {
    plan = makeToolathlonEnvironmentPlan(task, workspace, options);
  } catch (error) {
    return {
      kind: TOOLATHLON_ENVIRONMENT_KIND,
      dataset: TOOLATHLON_DATASET,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      commandLog,
    };
  }
  const launchTime = cleanText(options.launchTime) ?? new Date().toISOString().replace("T", " ").slice(0, 19);
  const context = {
    ...plan,
    status: options.dryRun === true ? "dry-run" : "provisioning",
    launchTime,
    commandLog,
    createdAt: new Date().toISOString(),
  };
  if (options.dryRun === true) return context;
  try {
    const globalConfigs = ensureToolathlonGlobalConfigs(plan.paths.repoRoot);
    mkdirSync(plan.paths.workspace, { recursive: true });
    mkdirSync(plan.paths.leaseDir, { recursive: true });
    const initialWorkspace = resolve(plan.paths.taskDir, "initial_workspace");
    if (existsSync(initialWorkspace)) {
      cpSync(initialWorkspace, plan.paths.workspace, { recursive: true });
    }
    writeFileSync(leaseManifestPath(plan.paths.leaseDir), JSON.stringify({
      kind: TOOLATHLON_LEASE_MANIFEST_KIND,
      nonce: plan.nonce,
      leaseId: plan.leaseId,
      taskId: plan.taskId,
      taskName: plan.taskName,
      workspace: plan.paths.workspace,
      launchTime,
      createdAt: context.createdAt,
    }, null, 2));
    if (plan.paths.preprocessScript !== null) {
      const run = runOfficialPython(plan.paths.repoRoot, plan.paths.preprocessScript, [
        "--agent_workspace", plan.paths.workspace,
        "--launch_time", launchTime,
      ], { ...options, timeout: options.preprocessTimeoutMs ?? PREPROCESS_TIMEOUT_MS }, commandLog);
      if (run.status !== 0 || run.error !== undefined) {
        const detail = run.error?.message ?? cleanText(run.stderr) ?? cleanText(run.stdout) ?? `exit ${run.status}`;
        throw new Error(`Toolathlon official preprocess failed: ${detail.slice(-2000)}`);
      }
    }
    if (!existsSync(plan.paths.workspace) || !statSync(plan.paths.workspace).isDirectory()) {
      throw new Error("Toolathlon lease did not pass its health gate: workspace directory missing after preprocess");
    }
    context.globalConfigsCreated = globalConfigs.created;
    context.lease = {
      leaseId: plan.leaseId,
      nonce: plan.nonce,
      manifestPath: leaseManifestPath(plan.paths.leaseDir),
      createdAt: context.createdAt,
    };
    context.status = "ready";
    return context;
  } catch (error) {
    try {
      destroyToolathlonEnvironment({ ...context, lease: context.lease ?? { leaseId: plan.leaseId, nonce: plan.nonce } }, options);
    } catch {
      // The provisioning failure below is the actionable signal.
    }
    context.status = "failed";
    context.error = error instanceof Error ? error.message : String(error);
    return context;
  }
}

export function toolathlonFixtureInstructions(context) {
  const workspace = context?.paths?.workspace ?? "the provided workspace";
  return [
    "This is an isolated Toolathlon task environment.",
    `Your accessible workspace directory is ${workspace}: any relative path the task mentions resolves inside that workspace.`,
    "Create or edit every artifact the task requests at its exact requested path and verify file contents before finishing.",
    "For check-and-fix-ALL integrity tasks: mechanically ENUMERATE every relevant element (e.g. all citations/refs/labels/fields) before concluding; treat any empty argument or any reference that does not resolve to an existing definition as a DEFECT to fix; never claim completion ('none missing'/'done') for an audit you have not exhaustively verified.",
    "When a task restricts work to a subset defined by an attribute, inspect each candidate item's content, verify it satisfies the stated filter, and EXCLUDE non-matching items before computing any aggregate or filling any form — never assume a folder/collection is homogeneous because items share a naming scheme.",
    "Work autonomously; there is no operator present and no further user information will arrive.",
  ].join(" ");
}

function failedEvaluation(error) {
  return {
    kind: TOOLATHLON_STATE_CHECK_KIND,
    required: true,
    pass: false,
    error,
  };
}

/**
 * Run the OFFICIAL Toolathlon checker for the task against the leased workspace.
 * Pass is decided exactly as the official TaskEvaluator decides it: the
 * evaluation entrypoint's exit code (0 == pass). Checker output can print the
 * expected reference state on mismatch, so stdout/stderr are redacted from the
 * returned evidence (hashes + operator-side log files only) — reference values
 * must never leak into public run artifacts.
 */
export function evaluateToolathlonTask(task, context, options = {}) {
  if (!isToolathlonTask(task)) return undefined;
  if (context?.status !== "ready" || cleanText(context?.lease?.leaseId) === undefined) {
    return failedEvaluation("isolated Toolathlon environment was not ready for post-agent evaluation");
  }
  const log = [];
  try {
    assertOwnedToolathlonLease(context);
    const resLogFile = cleanText(options.resLogFile) ?? resolve(context.paths.leaseDir, "res-log.json");
    if (!existsSync(resLogFile)) writeFileSync(resLogFile, "{}\n");
    const startedAt = Date.now();
    const run = runOfficialPython(context.paths.repoRoot, context.paths.evaluationScript, [
      "--res_log_file", resLogFile,
      "--agent_workspace", context.paths.workspace,
      "--groundtruth_workspace", context.paths.groundtruthDir,
      "--launch_time", context.launchTime ?? "",
    ], { ...options, timeout: options.evaluationTimeoutMs ?? EVALUATION_TIMEOUT_MS }, log);
    const durationMs = Date.now() - startedAt;
    const timedOut = run.error !== undefined && /ETIMEDOUT|timed?.?out/iu.test(String(run.error.message ?? ""));
    // Operator-side full output for forensics; never returned in evidence.
    writeFileSync(resolve(context.paths.leaseDir, "evaluation.stdout.log"), run.stdout);
    writeFileSync(resolve(context.paths.leaseDir, "evaluation.stderr.log"), run.stderr);
    return {
      kind: TOOLATHLON_STATE_CHECK_KIND,
      required: true,
      pass: run.status === 0 && run.error === undefined && !timedOut,
      evidence: {
        referenceValuesRedacted: true,
        exitCodeBasedGrading: true,
        verifierExitStatus: run.status,
        verifierSignal: run.signal,
        timedOut,
        durationMs,
        stdoutBytes: run.stdout.length,
        stderrBytes: run.stderr.length,
        stdoutSha256: sha256Hex(run.stdout),
        stderrSha256: sha256Hex(run.stderr),
        operatorLogDir: context.paths.leaseDir,
        checker: context.paths.evaluationScript,
        contentSha256: context.material?.contentSha256 ?? null,
      },
      source: `toolathlon official ${context.paths.evaluationScript} exit code for ${context.taskName}`,
    };
  } catch (error) {
    return failedEvaluation(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Flag-gated gold self-check for corpus validation only: apply the documented
 * expected final state (groundtruth_workspace, the same material the official
 * checker diffs against) onto the leased workspace, then grade with the
 * official checker. Valid for workspace-state tasks — which is every
 * local-pure task. Never used in agent runs; the receipt carries statuses
 * only, never groundtruth content.
 */
export function runToolathlonGoldCheck(task, context, options = {}) {
  const env = options.env ?? process.env;
  if (options.confirmGold !== true && env[TOOLATHLON_GOLD_ENV] !== "1") {
    throw new Error(`Toolathlon gold self-check is gated: pass confirmGold or set ${TOOLATHLON_GOLD_ENV}=1`);
  }
  if (!isToolathlonTask(task) || context?.status !== "ready") {
    throw new Error("Toolathlon gold self-check requires a ready environment");
  }
  assertOwnedToolathlonLease(context);
  if (!existsSync(context.paths.groundtruthDir)) {
    throw new Error(`Toolathlon task has no groundtruth_workspace: ${context.taskName}`);
  }
  const applied = [];
  for (const name of readdirSync(context.paths.groundtruthDir).sort()) {
    if (name === ".DS_Store") continue;
    const from = resolve(context.paths.groundtruthDir, name);
    const to = resolve(context.paths.workspace, name);
    cpSync(from, to, { recursive: true });
    applied.push(name);
    if (name.endsWith(".tar.gz")) {
      // Mirror the official preprocess convention: archives materialize as an
      // extracted tree, not as the tarball itself.
      const extract = normalizedRun(spawnSync("tar", ["-xzf", to, "-C", context.paths.workspace], {
        encoding: "utf8",
        timeout: 120_000,
      }));
      if (extract.status !== 0 || extract.error !== undefined) {
        throw new Error(`Toolathlon gold check could not extract ${name}: ${cleanText(extract.stderr) ?? extract.error?.message ?? `exit ${extract.status}`}`);
      }
      rmSync(to, { force: true });
    }
  }
  const oracle = evaluateToolathlonTask(task, context, options);
  return {
    kind: TOOLATHLON_GOLD_CHECK_KIND,
    taskName: context.taskName,
    appliedEntries: applied.length,
    oracle,
    pass: oracle?.pass === true,
  };
}

export function destroyToolathlonEnvironment(context, options = {}) {
  if (context === null || context === undefined) return { ok: true, skipped: true };
  const leaseDir = cleanText(context.paths?.leaseDir);
  const workspace = cleanText(context.paths?.workspace);
  if (leaseDir === undefined || workspace === undefined) return { ok: true, skipped: true };
  try {
    if (!existsSync(leaseManifestPath(leaseDir))) {
      // Nothing was leased (provisioning failed before the manifest was written).
      if (options.removeUnleasedWorkspace === true && existsSync(workspace)) rmSync(workspace, { recursive: true, force: true });
      if (existsSync(leaseDir)) rmSync(leaseDir, { recursive: true, force: true });
      return { ok: true, missing: true, leaseId: context.leaseId ?? null };
    }
    assertOwnedToolathlonLease(context);
    rmSync(workspace, { recursive: true, force: true });
    rmSync(leaseDir, { recursive: true, force: true });
    if (existsSync(workspace) || existsSync(leaseDir)) {
      throw new Error("Toolathlon lease removal reported success but paths still exist");
    }
    return { ok: true, leaseId: context.leaseId, destroyedAt: new Date().toISOString() };
  } catch (error) {
    return { ok: false, leaseId: context.leaseId ?? null, error: error instanceof Error ? error.message : String(error) };
  }
}

export function publicToolathlonLeaseReceipt(context) {
  if (context === null || context === undefined) return undefined;
  return {
    kind: "omega-tui-sim-toolathlon-lease-attestation/v1",
    dataset: TOOLATHLON_DATASET,
    taskId: context.taskId ?? null,
    taskName: context.taskName ?? null,
    classification: context.classification ?? null,
    leaseId: context.lease?.leaseId ?? context.leaseId ?? null,
    contentSha256: context.material?.contentSha256 ?? null,
    createdAt: context.lease?.createdAt ?? context.createdAt ?? null,
    status: context.status ?? null,
  };
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const gold = args.includes("--gold");
  const keep = args.includes("--keep");
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const [taskName, workspace] = positional;
  if (taskName === undefined || workspace === undefined) {
    console.error("usage: node toolathlon-environment.mjs <taskName> <workspace> [--gold] [--keep]");
    process.exit(2);
  }
  const taskDir = resolve(resolveToolathlonRepoRoot(process.env), TOOLATHLON_TASK_ROOT, taskName);
  const material = readToolathlonTaskMaterial(taskDir);
  const task = {
    id: `toolathlon-${material.taskName}`,
    family: TOOLATHLON_FAMILY,
    toolathlon: {
      taskName: material.taskName,
      contentSha256: material.contentSha256,
    },
  };
  const context = provisionToolathlonEnvironment(task, workspace, { taskDir });
  const output = { environment: publicToolathlonLeaseReceipt(context), status: context.status, error: context.error };
  try {
    if (context.status === "ready") {
      output.negativeControl = evaluateToolathlonTask(task, context);
      if (gold) output.goldCheck = runToolathlonGoldCheck(task, context, { confirmGold: true });
    }
  } finally {
    if (!keep) output.cleanup = destroyToolathlonEnvironment(context, { removeUnleasedWorkspace: true });
  }
  console.log(JSON.stringify(output, null, 2));
  if (context.status !== "ready" || (gold && output.goldCheck?.pass !== true)) process.exitCode = 1;
}
