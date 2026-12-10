import { spawnSync } from "node:child_process";

const OFFICIAL_SOURCE = "github:web-arena-x/webarena@dce04686a56253aefba7b18a4fa0937cf1dc987b config_files/test.raw.json";
const VERIFIED_REVISION = "6473f72db5dcefc97b5725b59e734504edc28a21";
const VERIFIED_SOURCE = `github:ServiceNow/webarena-verified@${VERIFIED_REVISION} assets/dataset/webarena-verified.json`;
const TASK_751_ID = "webarena-751";
const TASK_751_SOURCE = `${OFFICIAL_SOURCE} task_id=751 program_html; host-private GitLab container state`;

const TASK_751_PROGRAM_HTML = Object.freeze([
  {
    url: "__GITLAB__/byteblaze/AGISite",
    locator: "document.querySelector('.visibility-icon').getAttribute('title')",
    requiredContents: { must_include: ["Private"] },
  },
  {
    url: "__GITLAB__/byteblaze/AGISite",
    locator: "document.querySelector('.home-panel-description-markdown').outerText",
    requiredContents: {
      must_include: [
        "Example Jekyll site using GitLab Pages: https://pages.gitlab.io/jekyll |OR| A Jekyll site that uses Netlify for CI/CD instead of GitLab, but still with all the other great GitLab features.",
      ],
    },
  },
  {
    url: "__GITLAB__/byteblaze/AGISite/-/project_members",
    locator: "",
    requiredContents: { must_include: ["@Seirdy", "@vinta"] },
  },
]);

const TASK_751_STATE_SQL = String.raw`
WITH target_project AS (
  SELECT projects.id, projects.visibility_level, projects.description
  FROM projects
  JOIN namespaces ON namespaces.id = projects.namespace_id
  WHERE namespaces.path = 'byteblaze' AND projects.path = 'AGISite'
  LIMIT 1
), member_state AS (
  SELECT COUNT(DISTINCT LOWER(users.username))::integer AS present
  FROM target_project
  JOIN members ON members.source_id = target_project.id AND members.source_type = 'Project'
  JOIN users ON users.id = members.user_id
  WHERE LOWER(users.username) IN ('seirdy', 'vinta')
)
SELECT json_build_object(
  'projectExists', EXISTS(SELECT 1 FROM target_project),
  'visibilityPrivate', COALESCE((SELECT visibility_level = 0 FROM target_project), FALSE),
  'jekyllTemplate', COALESCE((SELECT BTRIM(description) IN (
    'Example Jekyll site using GitLab Pages: https://pages.gitlab.io/jekyll',
    'A Jekyll site that uses Netlify for CI/CD instead of GitLab, but still with all the other great GitLab features.'
  ) FROM target_project), FALSE),
  'requiredMembersPresent', (SELECT present FROM member_state),
  'requiredMemberCount', 2
);
`;

const TASK_751_PROBE_SQL = "SELECT json_build_object('psql', TRUE, 'projectsReadable', to_regclass('public.projects') IS NOT NULL);";

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string");
}

function taskEval(task) {
  return task?.eval ?? task?.webarena?.sourceTask?.eval;
}

function verifiedAgentResponseConfig(task) {
  const evaluation = taskEval(task);
  if (!Array.isArray(evaluation)) return undefined;
  const agentResponses = evaluation.filter((entry) => entry?.evaluator === "AgentResponseEvaluator");
  return agentResponses.length === 1 ? agentResponses[0] : undefined;
}

function taskId(task) {
  return String(task?.id ?? "");
}

function sourceTaskId(task) {
  return task?.webarena?.sourceTask?.task_id ?? task?.source?.sourceTaskId;
}

function unsupported(reason, source = OFFICIAL_SOURCE, kind = "unsupported") {
  return {
    supported: false,
    required: true,
    kind,
    reason,
    source,
  };
}

function supported(evalTypes, source = OFFICIAL_SOURCE, kind = "string_match", requiredFactorySites = undefined) {
  return {
    supported: true,
    required: true,
    kind,
    evalTypes: [...evalTypes],
    ...(requiredFactorySites !== undefined ? { requiredFactorySites: [...requiredFactorySites] } : {}),
    source,
  };
}

function sameStringArray(actual, expected) {
  return Array.isArray(actual)
    && actual.length === expected.length
    && actual.every((entry, index) => entry === expected[index]);
}

function isCanonicalTask751ProgramHtml(task, programHtml) {
  if (taskId(task) !== TASK_751_ID) return false;
  const numericSourceId = sourceTaskId(task);
  if (numericSourceId !== undefined && Number(numericSourceId) !== 751) return false;
  if (!Array.isArray(programHtml) || programHtml.length !== TASK_751_PROGRAM_HTML.length) return false;

  return TASK_751_PROGRAM_HTML.every((expected, index) => {
    const actual = programHtml[index];
    if (!record(actual) || actual.url !== expected.url || actual.locator !== expected.locator) return false;
    const keys = Object.keys(actual.required_contents ?? {});
    return keys.length === 1
      && keys[0] === "must_include"
      && sameStringArray(actual.required_contents.must_include, expected.requiredContents.must_include);
  });
}

function stringMatchSupport(referenceAnswers) {
  if (!record(referenceAnswers)) return unsupported("string_match requires reference_answers");
  const approaches = Object.keys(referenceAnswers);
  if (approaches.length === 0) return unsupported("string_match reference_answers is empty");
  if (approaches.includes("fuzzy_match")) return unsupported("fuzzy_match requires a private model judge and is unsupported");
  const unknown = approaches.filter((approach) => !["exact_match", "must_include"].includes(approach));
  if (unknown.length > 0) return unsupported(`unsupported string_match approach: ${unknown.join(", ")}`);
  if (Object.hasOwn(referenceAnswers, "exact_match") && typeof referenceAnswers.exact_match !== "string") {
    return unsupported("exact_match requires one string reference");
  }
  if (Object.hasOwn(referenceAnswers, "must_include") && !stringArray(referenceAnswers.must_include)) {
    return unsupported("must_include requires a non-empty string array");
  }
  return supported(["string_match"]);
}

function verifiedAgentResponseSupport(task) {
  if (
    task?.source?.dataset !== "ServiceNow/webarena-verified" ||
    task?.source?.revision !== VERIFIED_REVISION
  ) {
    return unsupported("WebArena-Verified task provenance is not pinned to the supported source revision", VERIFIED_SOURCE, "webarena-verified-agent-response");
  }
  const evaluation = taskEval(task);
  if (!Array.isArray(evaluation) || evaluation.length === 0) {
    return unsupported("WebArena-Verified task has no evaluator array", VERIFIED_SOURCE, "webarena-verified-agent-response");
  }
  const unsupportedEvaluators = evaluation.filter((entry) => entry?.evaluator !== "AgentResponseEvaluator");
  if (unsupportedEvaluators.length > 0) {
    return unsupported(
      `unsupported WebArena-Verified evaluator: ${unsupportedEvaluators.map((entry) => String(entry?.evaluator ?? "unknown")).join(", ")}`,
      VERIFIED_SOURCE,
      "webarena-verified-agent-response",
    );
  }
  const config = verifiedAgentResponseConfig(task);
  if (!record(config) || !record(config.expected) || !record(config.results_schema)) {
    return unsupported("WebArena-Verified AgentResponseEvaluator metadata is invalid", VERIFIED_SOURCE, "webarena-verified-agent-response");
  }
  const schema = config.results_schema;
  const itemSchema = record(schema.items) ? schema.items : undefined;
  const expected = config.expected;
  if (
    String(expected.task_type ?? "").toUpperCase() !== "RETRIEVE" ||
    String(expected.status ?? "").toUpperCase() !== "SUCCESS"
  ) {
    return unsupported("only successful WebArena-Verified retrieval responses are supported", VERIFIED_SOURCE, "webarena-verified-agent-response");
  }
  if (
    schema.type !== "array" ||
    itemSchema?.type !== "string" ||
    Object.hasOwn(itemSchema, "format") ||
    !stringArray(expected.retrieved_data) ||
    expected.retrieved_data.some((value) => !/^[\x20-\x7e]+$/u.test(value)) ||
    (config.ordered !== undefined && typeof config.ordered !== "boolean")
  ) {
    return unsupported(
      "only plain-ASCII string-array WebArena-Verified retrieval schemas are supported",
      VERIFIED_SOURCE,
      "webarena-verified-agent-response",
    );
  }
  return supported(["AgentResponseEvaluator"], VERIFIED_SOURCE, "webarena-verified-agent-response");
}

export function detectOfficialWebArenaEvaluationSupport(task) {
  if (task?.family !== "webarena") return unsupported("task is not in the webarena family");
  const evaluation = taskEval(task);
  if (Array.isArray(evaluation)) return verifiedAgentResponseSupport(task);
  if (!record(evaluation) || !stringArray(evaluation.eval_types)) {
    return unsupported("WebArena task has no valid eval_types");
  }

  const evalTypes = evaluation.eval_types;
  const unknownTypes = evalTypes.filter((type) => !["string_match", "program_html"].includes(type));
  if (unknownTypes.length > 0) return unsupported(`unsupported WebArena eval type: ${unknownTypes.join(", ")}`);
  if (new Set(evalTypes).size !== evalTypes.length) return unsupported("duplicate WebArena eval types are unsupported");

  if (evalTypes.includes("string_match")) {
    const support = stringMatchSupport(evaluation.reference_answers);
    if (!support.supported) return support;
  }
  if (evalTypes.includes("program_html") && !isCanonicalTask751ProgramHtml(task, evaluation.program_html)) {
    return unsupported("program_html is supported only for canonical webarena-751 metadata", TASK_751_SOURCE, "program_html");
  }
  return supported(
    evalTypes,
    evalTypes.includes("program_html") ? TASK_751_SOURCE : OFFICIAL_SOURCE,
    evalTypes.includes("program_html") ? "webarena-751-gitlab-state" : "string_match",
    evalTypes.includes("program_html") ? ["gitlab"] : undefined,
  );
}

export function isOfficialWebArenaEvaluationSupported(task) {
  return detectOfficialWebArenaEvaluationSupport(task).supported;
}

export function cleanOfficialWebArenaAnswer(answer) {
  if (typeof answer !== "string") return undefined;
  let cleaned = answer.trim();
  if (
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
    || (cleaned.startsWith('"') && cleaned.endsWith('"'))
  ) {
    cleaned = cleaned.slice(1, -1);
  }
  return cleaned.toLowerCase();
}

export function officialWebArenaExactMatch(reference, prediction) {
  const cleanReference = cleanOfficialWebArenaAnswer(reference);
  const cleanPrediction = cleanOfficialWebArenaAnswer(prediction);
  return cleanReference !== undefined
    && cleanPrediction !== undefined
    && cleanPrediction === cleanReference;
}

function wordTokens(value) {
  return value.match(/[\p{L}\p{M}_]+|\p{N}+(?:[.,]\p{N}+)*|[^\s]/gu) ?? [];
}

export function officialWebArenaMustInclude(reference, prediction, { tokenize = false } = {}) {
  const cleanReference = cleanOfficialWebArenaAnswer(reference);
  const cleanPrediction = cleanOfficialWebArenaAnswer(prediction);
  if (cleanReference === undefined || cleanPrediction === undefined) return false;
  if (tokenize && cleanReference.length === 1 && wordTokens(cleanReference).length === 1) {
    return wordTokens(cleanPrediction).includes(cleanReference);
  }
  return cleanPrediction.includes(cleanReference);
}

function result({ kind, pass, checks, source, evidence }) {
  return {
    kind,
    required: true,
    pass,
    checks,
    source,
    evidence,
  };
}

function failedSupportResult(kind, support) {
  return result({
    kind,
    pass: false,
    checks: [{ id: "official_evaluator_supported", pass: false, evidence: { reason: support.reason } }],
    source: support.source,
    evidence: { evaluated: false, failClosed: true },
  });
}

export function evaluateOfficialWebArenaStringMatch({ answer, referenceAnswers } = {}) {
  const support = stringMatchSupport(referenceAnswers);
  if (!support.supported) return failedSupportResult("webarena-official-string-match/v1", support);
  if (typeof answer !== "string") {
    return result({
      kind: "webarena-official-string-match/v1",
      pass: false,
      checks: [{ id: "answer_is_string", pass: false, evidence: { received: typeof answer } }],
      source: OFFICIAL_SOURCE,
      evidence: { evaluated: false, failClosed: true },
    });
  }

  // StringEvaluator cleans the stopped answer before applying each matching primitive.
  const prediction = cleanOfficialWebArenaAnswer(answer);
  const checks = [];
  if (Object.hasOwn(referenceAnswers, "exact_match")) {
    checks.push({
      id: "exact_match",
      pass: officialWebArenaExactMatch(referenceAnswers.exact_match, prediction),
      evidence: { comparison: "webarena-normalized-exact" },
    });
  }
  if (Object.hasOwn(referenceAnswers, "must_include")) {
    const tokenize = referenceAnswers.must_include.length === 1;
    for (let index = 0; index < referenceAnswers.must_include.length; index += 1) {
      checks.push({
        id: `must_include_${index + 1}`,
        pass: officialWebArenaMustInclude(referenceAnswers.must_include[index], prediction, { tokenize }),
        evidence: { comparison: tokenize ? "webarena-normalized-include-with-singleton-guard" : "webarena-normalized-include" },
      });
    }
  }
  return result({
    kind: "webarena-official-string-match/v1",
    pass: checks.every((check) => check.pass),
    checks,
    source: OFFICIAL_SOURCE,
    evidence: { evaluated: true, referenceValuesRedacted: true },
  });
}

function verifiedString(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[\u2122\u00ae\u2120\u00a9]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase()
    .replace(/^['"`.,;:!?]+|['"`.,;:!?]+$/gu, "");
}

function parseVerifiedAgentResponse(answer) {
  if (typeof answer !== "string") return undefined;
  const codeBlock = /```(?:json)?\s*\n?(.*?)\n?```/isu.exec(answer);
  const source = (codeBlock?.[1] ?? answer).trim();
  try {
    const parsed = JSON.parse(source);
    return record(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function sameVerifiedStringArray(actual, expected, ordered) {
  if (!Array.isArray(actual) || actual.length !== expected.length || actual.some((value) => typeof value !== "string")) {
    return false;
  }
  const left = actual.map(verifiedString);
  const right = expected.map(verifiedString);
  if (ordered) return left.every((value, index) => value === right[index]);
  left.sort();
  right.sort();
  return left.every((value, index) => value === right[index]);
}

export function evaluateOfficialWebArenaVerifiedAgentResponse({ task, answer } = {}) {
  const support = verifiedAgentResponseSupport(task);
  if (!support.supported) return failedSupportResult("webarena-verified-agent-response/v1", support);
  const config = verifiedAgentResponseConfig(task);
  const expected = config.expected;
  const response = parseVerifiedAgentResponse(answer);
  const checks = [
    { id: "response_is_json_object", pass: response !== undefined, evidence: { comparison: "webarena-verified-json-envelope" } },
    {
      id: "task_type",
      pass: response !== undefined && String(response.task_type ?? response.performed_operation ?? "").toUpperCase() === String(expected.task_type).toUpperCase(),
      evidence: { comparison: "webarena-verified-normalized-enum" },
    },
    {
      id: "status",
      pass: response !== undefined && String(response.status ?? "").toUpperCase() === String(expected.status).toUpperCase(),
      evidence: { comparison: "webarena-verified-normalized-enum" },
    },
    {
      id: "retrieved_data",
      pass: response !== undefined && sameVerifiedStringArray(response.retrieved_data, expected.retrieved_data, config.ordered === true),
      evidence: { comparison: config.ordered === true ? "webarena-verified-ordered-string-array" : "webarena-verified-unordered-string-array" },
    },
  ];
  return result({
    kind: "webarena-verified-agent-response/v1",
    pass: checks.every((check) => check.pass),
    checks,
    source: VERIFIED_SOURCE,
    evidence: {
      evaluated: true,
      evaluator: "AgentResponseEvaluator",
      schemaSubset: "plain-ascii-string-array/v1",
      referenceValuesRedacted: true,
    },
  });
}

function cleanContainer(value) {
  const container = typeof value === "string" ? value.trim() : "";
  return container.length > 0 && container.length <= 256 && !/[\0\r\n]/u.test(container) ? container : undefined;
}

function stderrPreview(run) {
  return String(run?.stderr ?? "").replace(/\s+/gu, " ").trim().slice(0, 240);
}

function parseTask751State(stdout) {
  const lines = String(stdout ?? "").trim().split("\n").map((line) => line.trim()).filter(Boolean);
  const payload = lines.findLast((line) => line.startsWith("{") && line.endsWith("}"));
  if (payload === undefined) throw new Error("GitLab oracle returned no state");
  const state = JSON.parse(payload);
  if (
    !record(state)
    || typeof state.projectExists !== "boolean"
    || typeof state.visibilityPrivate !== "boolean"
    || typeof state.jekyllTemplate !== "boolean"
    || !Number.isInteger(state.requiredMembersPresent)
    || state.requiredMemberCount !== 2
    || state.requiredMembersPresent < 0
    || state.requiredMembersPresent > state.requiredMemberCount
  ) {
    throw new Error("GitLab oracle returned invalid state");
  }
  return state;
}

function runGitLabPsql({ container, sql, spawn = spawnSync, timeout = 30_000 }) {
  const safeContainer = cleanContainer(container);
  if (safeContainer === undefined) {
    return { ok: false, status: null, error: "a valid host-private GitLab container is required", stderrPreview: "" };
  }
  let run;
  try {
    run = spawn("docker", [
      "exec",
      "-u",
      "gitlab-psql",
      safeContainer,
      "/opt/gitlab/embedded/bin/psql",
      "-h",
      "/var/opt/gitlab/postgresql",
      "-d",
      "gitlabhq_production",
      "-X",
      "-A",
      "-t",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      sql,
    ], {
      encoding: "utf8",
      timeout,
      maxBuffer: 2 * 1024 * 1024,
    });
  } catch (error) {
    return {
      ok: false,
      status: null,
      error: error instanceof Error ? error.message : String(error),
      stderrPreview: "",
    };
  }
  if (run?.status !== 0 || run?.error !== undefined) {
    return {
      ok: false,
      status: run?.status ?? null,
      error: run?.error?.message ?? `GitLab psql exited with status ${run?.status ?? "unknown"}`,
      stderrPreview: stderrPreview(run),
    };
  }
  return { ok: true, status: run.status, stdout: String(run.stdout ?? ""), stderrPreview: stderrPreview(run) };
}

export function readWebArena751GitLabState({ container, spawn = spawnSync, timeout = 30_000 } = {}) {
  const run = runGitLabPsql({ container, sql: TASK_751_STATE_SQL, spawn, timeout });
  if (!run.ok) return run;
  try {
    return { ok: true, status: run.status, state: parseTask751State(run.stdout), stderrPreview: run.stderrPreview };
  } catch (error) {
    return {
      ok: false,
      status: run.status,
      error: error instanceof Error ? error.message : String(error),
      stderrPreview: run.stderrPreview,
    };
  }
}

function runTask751Probe({ container, spawn = spawnSync, timeout = 30_000 } = {}) {
  const run = runGitLabPsql({ container, sql: TASK_751_PROBE_SQL, spawn, timeout });
  if (!run.ok) return run;
  const line = run.stdout.split("\n").map((entry) => entry.trim())
    .findLast((entry) => entry.startsWith("{") && entry.endsWith("}"));
  if (line === undefined) {
    return { ok: false, status: run.status, error: "GitLab readiness probe returned no receipt", stderrPreview: run.stderrPreview };
  }
  try {
    const receipt = JSON.parse(line);
    if (receipt?.psql !== true || receipt?.projectsReadable !== true) throw new Error("invalid probe receipt");
    return { ok: true, status: run.status, stderrPreview: run.stderrPreview };
  } catch (error) {
    return {
      ok: false,
      status: run.status,
      error: `GitLab readiness probe returned ${error instanceof Error ? error.message : String(error)}`,
      stderrPreview: run.stderrPreview,
    };
  }
}

export function evaluateOfficialWebArenaProgramHtml({ task, container, spawn = spawnSync, timeout } = {}) {
  const evaluation = taskEval(task);
  if (!isCanonicalTask751ProgramHtml(task, evaluation?.program_html)) {
    return failedSupportResult("webarena-official-program-html/v1", unsupported(
      "program_html is supported only for canonical webarena-751 metadata",
      TASK_751_SOURCE,
    ));
  }

  const oracle = readWebArena751GitLabState({ container, spawn, timeout });
  if (!oracle.ok) {
    return result({
      kind: "webarena-official-program-html/v1",
      pass: false,
      checks: [{ id: "host_private_gitlab_state_readable", pass: false, evidence: { status: oracle.status, error: oracle.error } }],
      source: TASK_751_SOURCE,
      evidence: { oracle: "gitlab-psql-container-state", querySucceeded: false },
    });
  }

  const state = oracle.state;
  const checks = [
    { id: "project_exists", pass: state.projectExists, evidence: { exists: state.projectExists } },
    { id: "private_visibility", pass: state.projectExists && state.visibilityPrivate, evidence: { private: state.visibilityPrivate } },
    { id: "jekyll_template_description", pass: state.projectExists && state.jekyllTemplate, evidence: { officialVariantMatched: state.jekyllTemplate } },
    {
      id: "required_members_exist",
      pass: state.projectExists && state.requiredMembersPresent === state.requiredMemberCount,
      evidence: { presentCount: state.requiredMembersPresent, requiredCount: state.requiredMemberCount },
    },
  ];
  return result({
    kind: "webarena-official-program-html/v1",
    pass: checks.every((check) => check.pass),
    checks,
    source: TASK_751_SOURCE,
    evidence: {
      oracle: "gitlab-psql-container-state",
      querySucceeded: true,
      dockerStatus: oracle.status,
      referenceValuesRedacted: true,
    },
  });
}

export function evaluateOfficialWebArenaTask({ task, answer, container, lease, spawn = spawnSync, timeout } = {}) {
  const support = detectOfficialWebArenaEvaluationSupport(task);
  if (!support.supported) return failedSupportResult("webarena-official-evaluation/v1", support);
  const evaluation = taskEval(task);
  if (Array.isArray(evaluation)) {
    const verified = evaluateOfficialWebArenaVerifiedAgentResponse({ task, answer });
    return result({
      kind: "webarena-verified-official-evaluation/v1",
      pass: verified.pass,
      checks: verified.checks,
      source: support.source,
      evidence: {
        evaluated: true,
        evalTypes: ["AgentResponseEvaluator"],
        schemaSubset: "plain-ascii-string-array/v1",
        referenceValuesRedacted: true,
      },
    });
  }
  const evaluations = [];
  if (evaluation.eval_types.includes("string_match")) {
    evaluations.push(evaluateOfficialWebArenaStringMatch({ answer, referenceAnswers: evaluation.reference_answers }));
  }
  if (evaluation.eval_types.includes("program_html")) {
    evaluations.push(evaluateOfficialWebArenaProgramHtml({
      task,
      container: container ?? lease?.oracle?.container,
      spawn,
      timeout,
    }));
  }
  return result({
    kind: "webarena-official-evaluation/v1",
    pass: evaluations.every((evaluationResult) => evaluationResult.pass),
    checks: evaluations.flatMap((evaluationResult) => evaluationResult.checks),
    source: support.source,
    evidence: {
      evaluated: true,
      evalTypes: [...evaluation.eval_types],
      referenceValuesRedacted: true,
    },
  });
}

export function webArenaOfficialEvaluatorSupport(task) {
  return detectOfficialWebArenaEvaluationSupport(task);
}

export function probeWebArenaOfficialEvaluator(task, lease, options = {}) {
  const support = webArenaOfficialEvaluatorSupport(task);
  if (!support.supported) {
    return {
      ok: false,
      required: true,
      kind: support.kind,
      reason: support.reason,
      source: support.source,
      checks: [{ id: "official_evaluator_supported", pass: false }],
      evidence: { failClosed: true },
    };
  }
  if (!support.evalTypes.includes("program_html")) {
    return {
      ok: true,
      required: true,
      kind: support.kind,
      source: support.source,
      checks: [{ id: "official_evaluator_config_valid", pass: true }],
      evidence: { hostQueryRequired: false, referenceValuesRedacted: true },
    };
  }

  const probe = runTask751Probe({
    container: lease?.oracle?.container,
    spawn: options.spawn ?? spawnSync,
    timeout: options.timeout,
  });
  return {
    ok: probe.ok,
    required: true,
    kind: support.kind,
    ...(probe.ok ? {} : { reason: probe.error }),
    source: support.source,
    checks: [{ id: "host_private_gitlab_psql_readable", pass: probe.ok }],
    evidence: {
      hostQueryRequired: true,
      querySucceeded: probe.ok,
      status: probe.status,
      stderrPreview: probe.stderrPreview,
      referenceValuesRedacted: true,
    },
  };
}

export function evaluateWebArenaOfficialTask({ task, lease, answer } = {}, options = {}) {
  return evaluateOfficialWebArenaTask({
    task,
    lease,
    answer,
    container: options.container,
    spawn: options.spawn ?? spawnSync,
    timeout: options.timeout,
  });
}

export const detectWebArenaOfficialEvaluationSupport = detectOfficialWebArenaEvaluationSupport;
export const supportsOfficialWebArenaEvaluation = isOfficialWebArenaEvaluationSupported;
export const evaluateWebArenaOfficial = evaluateWebArenaOfficialTask;
