import { fileURLToPath } from "node:url";

export const HARD_PROBE_RUNTIME_PLAN_PROTOCOL = "omega-hard-probe-runtime-plan/v0";

const DEFAULT_ROLE_WALL_MS = 15 * 60 * 1000;
const DEFAULT_ROLE_TURNS = 256;
const DEFAULT_CONCURRENCY = 8;

function cleanBenchmark(value) {
  return String(value || "").trim().toLowerCase();
}

function cleanTask(value) {
  return String(value || "").trim().replace(/\*+$/, "");
}

export function shellValue(value) {
  const text = String(value ?? "");
  return /^[A-Za-z0-9_.,:+=/@-]+$/.test(text) ? text : "'" + text.replace(/'/g, "'\\''") + "'";
}

function envPairs(env) {
  return Object.entries(env || {}).filter(([, value]) => value !== undefined && value !== null && value !== "");
}

export function renderEnvPrefix(env) {
  return envPairs(env).map(([key, value]) => key + "=" + shellValue(value)).join(" ");
}

function commonProbeEnv({ wallMs, turns, concurrency } = {}) {
  return {
    OMEGA_ORG_MAX_TASKS: "1",
    OMEGA_ORG_EXIT_AFTER_ORACLE: "1",
    OMEGA_ORG_FRESH_FAIL_RETRIES: "99",
    OMEGA_ORG_CELL_MESH_PROTOCOL: "1",
    OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1",
    // Keep triangulation in runtime-default mode. OMEGA_ORG_HARD_PROBE=1 bounds
    // verifier/refuter agents to tiny advisory budgets and starves hard tasks.
    OMEGA_ORG_HARD_PROBE: "0",
    OMEGA_ORG_BOUNDED_PROBE: "0",
    OMEGA_ORG_PROOF_PROBE: "0",
    OMEGA_ORG_PRODUCER_PROOF_ATTEMPTS: "2",
    OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE: "1",
    OMEGA_AUTOPILOT_PROMOTE: "0",
    OMEGA_PROBE_WALL_NOTE: "deep-one-task-hard-probe",
    OMEGA_PROBE_CONCURRENCY_NOTE: String(Math.max(1, Number(concurrency) || DEFAULT_CONCURRENCY)),
  };
}

export function hardProbeRuntimeEnv({
  benchmark,
  task,
  wallMs = DEFAULT_ROLE_WALL_MS,
  turns = DEFAULT_ROLE_TURNS,
  concurrency = DEFAULT_CONCURRENCY,
  extraEnv = {},
} = {}) {
  const bench = cleanBenchmark(benchmark);
  const taskId = cleanTask(task);
  const roleWall = String(Math.max(60000, Number(wallMs) || DEFAULT_ROLE_WALL_MS));
  const roleTurns = String(Math.max(16, Number(turns) || DEFAULT_ROLE_TURNS));
  const waveConcurrency = String(Math.max(1, Math.min(64, Number(concurrency) || DEFAULT_CONCURRENCY)));
  const oracleWall = String(Math.max(60000, Number(roleWall) * 2 + 120000));
  const sweArtifactTurns = String(Math.max(64, Math.ceil(Number(roleTurns) / 2)));
  const common = commonProbeEnv({ wallMs: roleWall, turns: roleTurns, concurrency: waveConcurrency });

  if (bench === "tb2") {
    return {
      ...common,
      OMEGA_ORG_SELECTED_BENCHMARKS: "tb2",
      OMEGA_TB2_ONLY: taskId,
      OMEGA_ORG_CELL_ROLE_TB2_WALL_MS: roleWall,
      OMEGA_ORG_CELL_ROLE_TB2_TURNS: roleTurns,
      OMEGA_ORG_CELL_WAVE_TB2_CONCURRENCY: waveConcurrency,
      OMEGA_ORG_ORACLE_TB2_WALL_MS: oracleWall,
      OMEGA_TB2_VERIFIER_PROCESS_HYGIENE: "1",
      OMEGA_TB2_VERIFIER_HYGIENE_INTERVAL_SEC: "20",
      OMEGA_TB2_VERIFIER_CHROME_STALE_SEC: "45",
      OMEGA_TB2_VERIFIER_HYGIENE_MAX_KILLS: "32",
      ...extraEnv,
    };
  }

  if (bench === "swe") {
    return {
      ...common,
      OMEGA_ORG_SELECTED_BENCHMARKS: "swe",
      SWE_INSTANCE_IDS: taskId,
      OMEGA_SWE_REQUIRE_VERIFY: "1",
      SWE_PRO_CONTAINER_MEMORY: "2g",
      OMEGA_ORG_CELL_ROLE_SWE_WALL_MS: roleWall,
      OMEGA_ORG_CELL_ROLE_SWE_TURNS: roleTurns,
      OMEGA_ORG_CELL_WAVE_SWE_CONCURRENCY: waveConcurrency,
      OMEGA_ORG_ORACLE_SWE_WALL_MS: oracleWall,
      OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MS: roleWall,
      OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_TURNS: sweArtifactTurns,
      ...extraEnv,
    };
  }

  return {
    ...common,
    OMEGA_ORG_SELECTED_BENCHMARKS: bench || "all",
    ...extraEnv,
  };
}

export function hardProbeRuntimeCommand(options = {}) {
  const env = hardProbeRuntimeEnv(options);
  return renderEnvPrefix(env) + " node rsi/runtime/omega-org.mjs";
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[hard-probe-runtime-plan-selftest] FAIL " + name);
    }
  };

  const tb2 = hardProbeRuntimeEnv({ benchmark: "tb2", task: "filter-js-from-html" });
  ok("tb2 selects only requested task", tb2.OMEGA_ORG_SELECTED_BENCHMARKS === "tb2" && tb2.OMEGA_TB2_ONLY === "filter-js-from-html");
  ok("tb2 carries fifteen-minute role wall", tb2.OMEGA_ORG_CELL_ROLE_TB2_WALL_MS === String(DEFAULT_ROLE_WALL_MS));
  ok("tb2 carries bounded oracle wall", tb2.OMEGA_ORG_ORACLE_TB2_WALL_MS === String(DEFAULT_ROLE_WALL_MS * 2 + 120000));
  ok("hard probe leaves producer-proof gate bounded by its component", !("OMEGA_ORG_PRODUCER_PROOF_WALL_MS" in tb2) && !("OMEGA_ORG_PRODUCER_PROOF_TURNS" in tb2));
  ok("tb2 enables verifier hygiene", tb2.OMEGA_TB2_VERIFIER_PROCESS_HYGIENE === "1");
  ok("deep probe avoids tiny hard-probe triangulation", tb2.OMEGA_ORG_HARD_PROBE === "0" && tb2.OMEGA_ORG_BOUNDED_PROBE === "0");

  const swe = hardProbeRuntimeEnv({ benchmark: "swe", task: "instance_x" });
  ok("swe pins instance id", swe.OMEGA_ORG_SELECTED_BENCHMARKS === "swe" && swe.SWE_INSTANCE_IDS === "instance_x");
  ok("swe requires execution verification", swe.OMEGA_SWE_REQUIRE_VERIFY === "1");
  ok("swe carries bounded oracle wall", swe.OMEGA_ORG_ORACLE_SWE_WALL_MS === String(DEFAULT_ROLE_WALL_MS * 2 + 120000));
  ok("swe carries deep artifact finalizer budget", swe.OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MS === String(DEFAULT_ROLE_WALL_MS) && swe.OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_TURNS === "128");
  ok("command renders shell env", /OMEGA_ORG_CELL_ROLE_TB2_WALL_MS=900000/.test(hardProbeRuntimeCommand({ benchmark: "tb2", task: "a" })));
  ok("shell quoting handles spaces", shellValue("a b").startsWith("'") && shellValue("a'b").includes("'\\''"));

  console.log("[hard-probe-runtime-plan-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
