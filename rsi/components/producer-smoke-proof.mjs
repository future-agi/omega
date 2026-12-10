// producer-smoke-proof - oracle-free execution proof for a candidate artifact.
//
// This is not the hidden benchmark oracle. It records that a producer ran a
// public, task-local smoke command against its own artifact/container before
// asking the external oracle to grade pass@1.
import { fileURLToPath } from "node:url";

export const PRODUCER_SMOKE_PROOF_PROTOCOL = "omega-producer-smoke-proof/v0";

function clean(value, max = 4000) {
  return String(value == null ? "" : value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

function compactMultiline(value, max = 600) {
  const text = clean(value, max * 3).replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

function smokeResultDiagnostics(result = {}) {
  const r = result && typeof result === "object" ? result : {};
  const parts = [];
  if (r.stderr) parts.push("stderr=" + compactMultiline(r.stderr, 900));
  if (r.stdout) parts.push("stdout=" + compactMultiline(r.stdout, 900));
  if (r.error) parts.push("error=" + compactMultiline(r.error, 360));
  if (r.reason) parts.push("reason=" + compactMultiline(r.reason, 360));
  return parts.join(" | ").slice(0, 1800);
}

function normBenchmark(value) {
  const s = clean(value, 80).toLowerCase();
  if (s.includes("tb")) return "tb2";
  if (s.includes("swe")) return "swe";
  if (s.includes("arc")) return "arc";
  return s || "general";
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

export function referencesHiddenOracle(command = "") {
  return /(?:^|[\s;&|])(?:\/tests\b|test_outputs\.py\b|\/logs\/verifier\b|reward\.(?:json|txt)\b)|(?:^|\/)(?:solution|solve)\.sh\b|\/solution\//i.test(clean(command));
}

export function isDiagnosticOnlyCommand(command = "") {
  const lines = clean(command)
    .split(/\n|&&|;|\|\|/)
    .map((line) => line.trim().replace(/^timeout\s+\S+\s+/, "").replace(/^bash\s+-lc\s+['"]?/, ""))
    .filter(Boolean);
  if (!lines.length) return true;
  const diagnostic = /^(?:sudo\s+)?(?:ls|pwd|find|cat|grep|rg|head|tail|tree|whoami|id|env|printenv|which|whereis|stat|file|du|df|ps|top|wc|echo|printf)\b/i;
  return lines.every((line) => diagnostic.test(line));
}

export function looksLikeProducerSmokeCommand(command = "") {
  const c = clean(command);
  if (!c || referencesHiddenOracle(c) || isDiagnosticOnlyCommand(c)) return false;
  return (
    /\b(?:python3?|node|ruby|perl|bash|sh|pytest|tox|nox|unittest|go\s+test|cargo\s+test|npm\s+(?:test|run)|pnpm\s+(?:test|run)|yarn\s+(?:test|run)|make\s+(?:test|check)|cmake|gcc|g\+\+|java|javac)\b/i.test(c) ||
    /(?:^|[\s;&|])\.\/[A-Za-z0-9_.\/-]+/.test(c) ||
    /\btest\s+[-a-zA-Z]+\s+\/?[A-Za-z0-9_.\/-]+/.test(c) ||
    /\[\s+[-a-zA-Z]+\s+\/?[A-Za-z0-9_.\/-]+\s+\]/.test(c)
  );
}

function commandLines(command = "") {
  return clean(command, 12000)
    .split(/\n|&&|;|\|\|/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function classifyProducerSmokeStrength({ benchmark = "general", command = "" } = {}) {
  const bench = normBenchmark(benchmark);
  const cmd = clean(command, 12000);
  const structuralOnlyMarker = /\bOMEGA_STRUCTURAL_SMOKE_ONLY=1\b/i.test(cmd);
  const replayMatch = cmd.match(/\bbash\s+\/tmp\/omega_candidate_proof\.sh\b/i);
  const proofRegion = replayMatch ? cmd.slice(replayMatch.index + replayMatch[0].length) : cmd;
  const lines = commandLines(proofRegion);
  const text = clean(proofRegion, 12000) || cmd;
  const hasTestRunner = /\b(?:pytest|unittest|tox|nox|go\s+test|cargo\s+test|npm\s+(?:test|run\s+test)|pnpm\s+(?:test|run\s+test)|yarn\s+(?:test|run\s+test)|make\s+(?:test|check)|ctest)\b/i.test(text);
  const hasExpectedGrep = /\bgrep\s+-q\b[\s\S]{0,160}(?:omega-port-open:|\b(?:PASS|expected|actual|success|error|output|similar|render|resolved)\b)/i.test(text);
  const hasBehaviorCheck = hasExpectedGrep || /\b(?:assert|cmp|diff|comm|md5sum|sha(?:1|256)sum|awk\b[\s\S]{0,120}(?:exit\s+1|assert)|python3?\b[\s\S]{0,320}(?:assert|subprocess|Popen|check_call|check_output|compare|similar|mse|rmse|expected|actual|golden)|node\b[\s\S]{0,320}(?:assert|spawnSync|execFileSync|expected|actual))\b/i.test(text);
  const runsProducedArtifact = /(?:^|[\s;&|])(?:\.\/|\/app\/)[A-Za-z0-9_.\/-]+(?:\s|$)/m.test(text) ||
    /\b(?:python3?|node|ruby|perl|bash|sh)\s+\/app\/[A-Za-z0-9_.\/-]+/i.test(text);
  const hasStructuralArtifactCheck = /\b(?:bad ppm header|ppm dimensions|blank image payload|image too small|producer image smoke ok|python3?\s+-m\s+py_compile|bash\s+-n|node\s+--check|test\s+-[sef]\s+\/app\/)\b/i.test(text);
  const staticOnly = lines.length > 0 && lines.every((line) => (
    /^bash\s+\/tmp\/omega_candidate_proof\.sh$/i.test(line) ||
    /^test\s+-[sef]\s+['"]?\/app\//i.test(line) ||
    /^(?:python3?|python)\s+-m\s+py_compile\b/i.test(line) ||
    /^bash\s+-n\b/i.test(line) ||
    /^node\s+--check\b/i.test(line) ||
    /^\w*gcc\b[\s\S]*\s-(?:fsyntax-only|c)\b/i.test(line) ||
    /^g\+\+\b[\s\S]*\s-(?:fsyntax-only|c)\b/i.test(line) ||
    /^true$/i.test(line)
  ));
  const strong = !structuralOnlyMarker && (hasTestRunner || hasBehaviorCheck);
  const structural = structuralOnlyMarker || (!strong && (staticOnly || hasStructuralArtifactCheck || runsProducedArtifact));
  return {
    protocol: PRODUCER_SMOKE_PROOF_PROTOCOL,
    benchmark: bench,
    strong,
    strength: strong ? "behavioral" : (staticOnly ? "static-only" : (structural ? "structural" : "weak")),
    hasTestRunner,
    hasBehaviorCheck,
    hasStructuralArtifactCheck,
    runsProducedArtifact,
    staticOnly,
    structural,
    reason: strong
      ? "behavioral-public-smoke"
      : (staticOnly ? "static-only-public-smoke" : (structural ? "structural-public-smoke" : "weak-public-smoke")),
  };
}

export function producerSmokeProofDecision({
  benchmark = "general",
  command = "",
  submit = true,
  env = process.env,
} = {}) {
  const bench = normBenchmark(benchmark);
  const cmd = clean(command, 12000);
  const enabled = envFlag(env, "OMEGA_ORG_PRODUCER_SMOKE_PROOF", true);
  if (!enabled) return { protocol: PRODUCER_SMOKE_PROOF_PROTOCOL, enabled, ok: false, benchmark: bench, command: cmd, submit: !!submit, reason: "disabled" };
  if (!cmd) return { protocol: PRODUCER_SMOKE_PROOF_PROTOCOL, enabled, ok: false, benchmark: bench, command: cmd, submit: !!submit, reason: "missing-command" };
  if (referencesHiddenOracle(cmd)) return { protocol: PRODUCER_SMOKE_PROOF_PROTOCOL, enabled, ok: false, benchmark: bench, command: cmd, submit: !!submit, reason: "hidden-oracle-reference" };
  if (!looksLikeProducerSmokeCommand(cmd)) return { protocol: PRODUCER_SMOKE_PROOF_PROTOCOL, enabled, ok: false, benchmark: bench, command: cmd, submit: !!submit, reason: "low-signal-smoke-command" };
  const strength = classifyProducerSmokeStrength({ benchmark: bench, command: cmd });
  return { protocol: PRODUCER_SMOKE_PROOF_PROTOCOL, enabled, ok: true, benchmark: bench, command: cmd, submit: submit !== false, reason: "producer-smoke-command", strong: strength.strong, strength: strength.strength, strengthReason: strength.reason };
}

export function producerSmokeExecutionPassed(result = {}) {
  return Number(result.exitCode) === 0 && result.timedOut !== true;
}

export function producerSmokeProofNextStep({
  benchmark = "general",
  command = "",
  decision = {},
  result = {},
  queued = false,
} = {}) {
  const bench = normBenchmark(benchmark);
  const passed = producerSmokeExecutionPassed(result);
  const strength = classifyProducerSmokeStrength({ benchmark: bench, command });
  if (bench === "tb2" && passed && queued !== true && strength.strong !== true) {
    return [
      "Smoke passed, but it was " + (strength.strength || "weak") + " evidence and did not queue a verified candidate.",
      "Rerun run_task_smoke with a behavioral public assertion, not only compile/run/file-exists.",
      "For generated images or files: run the producer, then assert a task-specific public property or expected public output with python/node/assert/cmp/diff. Header/shape/nonblank checks alone are structural.",
    ].join(" ");
  }
  if (bench === "tb2" && !passed && decision && decision.strong === true) {
    return "Behavioral smoke failed; fix the exact artifact error in stdout/stderr, then rerun run_task_smoke with the same public behavioral assertion.";
  }
  return "";
}

export function buildProducerSmokeCandidate({
  benchmark = "general",
  by = "member",
  workContainer = "",
  workContainerArtifactProof = null,
  command = "",
  result = {},
  decision = null,
  note = "",
} = {}) {
  const bench = normBenchmark(benchmark);
  const container = clean(workContainer, 240);
  const passed = producerSmokeExecutionPassed(result);
  const proofDecision = decision && typeof decision === "object"
    ? decision
    : producerSmokeProofDecision({ benchmark: bench, command, submit: true, env: {} });
  const recomputedStrength = classifyProducerSmokeStrength({ benchmark: bench, command });
  const strong = recomputedStrength.strong === true;
  if (bench === "tb2" && passed && container && strong) {
    return {
      by: clean(by, 80) || "member",
      workContainer: container,
      tb2WorkContainer: container,
      tb2Verified: true,
      note: clean(note, 180) || "producer-smoke-proof",
      ...(workContainerArtifactProof && typeof workContainerArtifactProof === "object"
        ? { workContainerArtifactProof }
        : {}),
      producerSmokeProof: {
        protocol: PRODUCER_SMOKE_PROOF_PROTOCOL,
        benchmark: bench,
        command: clean(command, 1000),
        exitCode: Number(result.exitCode),
        timedOut: false,
        strength: recomputedStrength.strength || proofDecision.strength || "behavioral",
      },
    };
  }
  return null;
}

export function producerSmokeProofAuditRow({
  ts = new Date().toISOString(),
  benchmark = "general",
  task = "",
  team = "",
  by = "member",
  workContainer = "",
  command = "",
  decision = {},
  result = {},
  queued = false,
  candidateCount = 0,
} = {}) {
  const diagnostic = smokeResultDiagnostics(result);
  const stderr = compactMultiline(result && result.stderr, 1000);
  const stdout = compactMultiline(result && result.stdout, 1000);
  const next = producerSmokeProofNextStep({ benchmark, command, decision, result, queued });
  return {
    ts,
    kind: "producer-smoke-proof",
    protocol: PRODUCER_SMOKE_PROOF_PROTOCOL,
    benchmark: normBenchmark(benchmark),
    task: clean(task, 160),
    team: clean(team, 80),
    by: clean(by, 80) || "member",
    workContainer: clean(workContainer, 240),
    command: clean(command, 1000),
    decisionReason: clean(decision && decision.reason, 180),
    strength: clean(decision && decision.strength, 80),
    strengthReason: clean(decision && decision.strengthReason, 180),
    strong: decision && decision.strong === true,
    ok: producerSmokeExecutionPassed(result),
    exitCode: Number(result && result.exitCode),
    timedOut: !!(result && result.timedOut),
    queued: !!queued,
    candidateCount: Math.max(0, Math.floor(Number(candidateCount) || 0)),
    ...(diagnostic ? { diagnostic } : {}),
    ...(stderr ? { stderr } : {}),
    ...(stdout ? { stdout } : {}),
    ...(next ? { next } : {}),
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("[producer-smoke-proof-selftest] FAIL " + name));

  ok("diagnostic-only rejected", producerSmokeProofDecision({ benchmark: "tb2", command: "ls -la /app" }).reason === "low-signal-smoke-command");
  ok("hidden oracle rejected", producerSmokeProofDecision({ benchmark: "tb2", command: "bash /tests/test.sh" }).reason === "hidden-oracle-reference");
  ok("task-local smoke accepted", producerSmokeProofDecision({ benchmark: "tb2", command: "python3 /app/check.py" }).ok === true);
  ok("static file/syntax smoke is weak", classifyProducerSmokeStrength({ benchmark: "tb2", command: "bash /tmp/omega_candidate_proof.sh\ntest -s /app/x.py && python3 -m py_compile /app/x.py" }).strength === "static-only");
  ok("image format smoke is structural, not behavioral", classifyProducerSmokeStrength({ benchmark: "tb2", command: "python3 - <<'PY'\nprint('producer image smoke ok')\nraise SystemExit('bad ppm header')\nPY" }).strength === "structural");
  ok("byte-count grep stays structural", classifyProducerSmokeStrength({ benchmark: "tb2", command: "test -s /app/image.ppm\ndd if=/app/image.ppm bs=1 count=1 2>/dev/null | wc -c | grep -q 1" }).strength !== "behavioral");
  ok("behavioral smoke is strong", classifyProducerSmokeStrength({ benchmark: "tb2", command: "python3 /app/check.py && python3 - <<'PY'\nassert open('/app/out.txt').read().strip() == 'ok'\nPY" }).strong === true);
  ok("public port probe smoke is strong", classifyProducerSmokeStrength({ benchmark: "tb2", command: "bash /tmp/omega_candidate_proof.sh\nsh -c 'for port in 2222; do echo omega-port-open:$port; done' | grep -q omega-port-open:" }).strong === true);
  ok("producer image sentinel grep is structural", classifyProducerSmokeStrength({ benchmark: "tb2", command: "sh -c '(echo producer image smoke ok) | grep -q producer image smoke ok'" }).strength === "structural");
  const longImageCommand = "printf filler >/dev/null\n".repeat(240) + "sh -c '(echo producer image smoke ok) | grep -q producer image smoke ok";
  ok("long producer image sentinel remains visible", classifyProducerSmokeStrength({ benchmark: "tb2", command: longImageCommand }).strength === "structural");
  ok("structural auto-smoke marker blocks behavioral promotion", classifyProducerSmokeStrength({ benchmark: "tb2", command: "OMEGA_STRUCTURAL_SMOKE_ONLY=1\npython3 - <<'PY'\nassert True\nPY" }).strong === false);
  ok("weak smoke does not build verified tb2 candidate", buildProducerSmokeCandidate({ benchmark: "tb2", by: "builder", workContainer: "omega-tb2-work-x", command: "bash /tmp/omega_candidate_proof.sh\ntest -s /app/x.py", result: { exitCode: 0 } }) === null);
  ok("stale strong metadata cannot verify structural smoke", buildProducerSmokeCandidate({
    benchmark: "tb2",
    by: "builder",
    workContainer: "omega-tb2-work-x",
    command: "test -s /app/image.ppm\ndd if=/app/image.ppm bs=1 count=1 2>/dev/null | wc -c | grep -q 1",
    decision: { strong: true, strength: "behavioral" },
    result: { exitCode: 0 },
  }) === null);
  const strongDecision = producerSmokeProofDecision({ benchmark: "tb2", command: "python3 /app/check.py && python3 - <<'PY'\nassert True\nPY" });
  const proof = { protocol: "omega-artifact-progress-guard/v0", ok: true, meaningfulPaths: ["/app/out.txt"], hiddenOraclePaths: [] };
  const cand = buildProducerSmokeCandidate({ benchmark: "tb2", by: "builder", workContainer: "omega-tb2-work-x", workContainerArtifactProof: proof, command: strongDecision.command, decision: strongDecision, result: { exitCode: 0 } });
  ok("tb2 passing smoke builds verified candidate", cand && cand.tb2Verified === true && cand.workContainer === "omega-tb2-work-x");
  ok("tb2 passing smoke preserves work-container proof", cand && cand.workContainerArtifactProof === proof);
  ok("failed smoke builds no candidate", buildProducerSmokeCandidate({ benchmark: "tb2", workContainer: "x", result: { exitCode: 1 } }) === null);
  const row = producerSmokeProofAuditRow({ benchmark: "tb2", task: "x", command: strongDecision.command, decision: strongDecision, result: { exitCode: 0 }, queued: true, candidateCount: 1 });
  ok("audit row has protocol and queued proof strength", row.protocol === PRODUCER_SMOKE_PROOF_PROTOCOL && row.ok === true && row.queued === true && row.strong === true);
  const weakPassRow = producerSmokeProofAuditRow({ benchmark: "tb2", task: "x", command: "./mystery", decision: producerSmokeProofDecision({ benchmark: "tb2", command: "./mystery" }), result: { exitCode: 0 }, queued: false });
  ok("weak passing smoke carries behavioral retry guidance", /behavioral public assertion/.test(weakPassRow.next || "") && /did not queue/.test(weakPassRow.next || ""));
  const failedRow = producerSmokeProofAuditRow({ benchmark: "tb2", task: "x", command: strongDecision.command, decision: strongDecision, result: { exitCode: 1, stderr: "bad ppm header: /app/image.ppm\ntrace detail" }, queued: false });
  ok("audit row preserves bounded failure diagnostic", /bad ppm header/.test(failedRow.diagnostic || "") && /bad ppm header/.test(failedRow.stderr || ""));
  console.log("[producer-smoke-proof-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
