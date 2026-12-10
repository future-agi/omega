// task-profile.mjs - generic task contracts for Omega's society runner.
//
// The society learns from prompts/tasks; benchmark names are only profiles that
// define the deliverable shape and checker. Keep ARC/TB2/SWE details here or in
// adapters, not scattered through the core society loop.
import { isLikelyTb2ScriptArtifact } from "./candidate-submission-quality.mjs";

export const TASK_PROFILE_PROTOCOL = "omega-task-profile/v0";

const PROFILE_ALIASES = new Map([
  ["arc-agi", "arc"],
  ["arc-agi-2", "arc"],
  ["swebench", "swe"],
  ["swe-bench", "swe"],
  ["tb", "tb2"],
  ["terminal-bench", "tb2"],
  ["terminal-bench-2", "tb2"],
  ["qa", "labelled"],
  ["labeled", "labelled"],
  ["dataset", "labelled"],
  ["prompt-task", "prompt"],
  ["free", "prompt"],
  ["matrix", "prompt"],
  ["generic", "prompt"],
  ["general", "prompt"],
]);

const PROFILE_CONTRACTS = {
  arc: {
    profile: "arc",
    artifactKind: "code",
    fields: ["code"],
    description: "a Python program containing def solve(grid)",
    readiness: "visible train-pair execution must pass before certification",
    checker: "ARC execution oracle",
  },
  swe: {
    profile: "swe",
    artifactKind: "patch",
    fields: ["patch"],
    description: "a minimal patch for the repository",
    readiness: "patch applies and the benchmark tests execute",
    checker: "SWE adapter oracle",
  },
  tb2: {
    profile: "tb2",
    artifactKind: "environment",
    fields: ["workContainer", "answer", "patch"],
    description: "working files/container plus a proposed answer or patch",
    readiness: "task smoke or official harness proof",
    checker: "TB2 adapter oracle",
  },
  gaia: {
    profile: "gaia",
    artifactKind: "answer",
    fields: ["answer"],
    description: "a sourced final answer",
    readiness: "answer is normalized and evidence is attached when available",
    checker: "GAIA exact-match oracle",
  },
  finance: {
    profile: "finance",
    artifactKind: "answer",
    fields: ["answer"],
    description: "a numeric answer with source facts, units, and calculation",
    readiness: "answer carries enough calculation context for numeric checking",
    checker: "finance numeric oracle",
  },
  labelled: {
    profile: "labelled",
    artifactKind: "answer",
    fields: ["answer"],
    description: "an answer for a labelled example",
    readiness: "labelled checker can compare the candidate with the expected label",
    checker: "task-local labelled checker",
  },
  prompt: {
    profile: "prompt",
    artifactKind: "deliverable",
    fields: ["answer", "patch", "code"],
    description: "a verifiable deliverable matching the task prompt",
    readiness: "task checker, rubric, or audit path can inspect the artifact",
    checker: "task-local checker when provided; otherwise audit-only",
  },
};

function safeStableStringify(value) {
  const seen = new WeakSet();
  return JSON.stringify(value, (_key, val) => {
    if (!val || typeof val !== "object") return val;
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    if (Array.isArray(val)) return val;
    return Object.keys(val).sort().reduce((out, k) => {
      out[k] = val[k];
      return out;
    }, {});
  });
}

function hashTaskSeed(value) {
  const s = safeStableStringify(value) || String(value || "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function cleanText(value, max = 100000) {
  if (value == null) return "";
  return String(value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

export function normalizeTaskProfile(value, fallback = "prompt") {
  const raw = cleanText(value || fallback, 80).toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  const aliased = PROFILE_ALIASES.get(raw) || raw || fallback;
  return PROFILE_CONTRACTS[aliased] ? aliased : "prompt";
}

export function taskProfileId(taskOrProfile) {
  if (typeof taskOrProfile === "string") return normalizeTaskProfile(taskOrProfile);
  const task = taskOrProfile || {};
  return normalizeTaskProfile(task.profile || task.taskProfile || task.benchmark || task.kind || "prompt");
}

export function artifactContractForProfile(taskOrProfile) {
  const profile = taskProfileId(taskOrProfile);
  return { ...PROFILE_CONTRACTS[profile] };
}

function inferTaskProfile(raw, defaultProfile = "prompt") {
  if (!raw || typeof raw !== "object") return normalizeTaskProfile(defaultProfile);
  if (raw.profile || raw.taskProfile) return normalizeTaskProfile(raw.profile || raw.taskProfile, defaultProfile);
  if (raw.benchmark || raw.bench) return normalizeTaskProfile(raw.benchmark || raw.bench, defaultProfile);
  if (Array.isArray(raw.train) && Array.isArray(raw.test)) return "arc";
  if (raw.expected != null || raw.label != null || raw.labels != null || raw.checker || raw.grader) return "labelled";
  return normalizeTaskProfile(defaultProfile);
}

function normalizeTask(raw, index, options = {}) {
  const source = options.source ? String(options.source) : "task-bundle";
  const defaultProfile = options.defaultProfile || "prompt";
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : { prompt: raw };
  const profile = inferTaskProfile(obj, defaultProfile);
  const explicitBenchmark = cleanText(obj.benchmark || obj.bench || "", 80);
  const benchmark = explicitBenchmark ? normalizeTaskProfile(explicitBenchmark, profile) : profile;
  const id = cleanText(obj.id || obj.taskId || obj.name || "", 120) || `${profile}-${index + 1}-${hashTaskSeed(obj).slice(0, 8)}`;
  return {
    ...obj,
    protocol: TASK_PROFILE_PROTOCOL,
    profile,
    benchmark,
    id,
    source,
  };
}

export function loadTaskBundle(input, options = {}) {
  if (input == null) return [];
  let value = input;
  if (typeof input === "string") {
    const text = input.trim();
    if (!text) return [];
    if (/^[\[{]/.test(text)) {
      try { value = JSON.parse(text); }
      catch { value = { prompt: text }; }
    } else {
      value = { prompt: text };
    }
  }
  const items = Array.isArray(value)
    ? value
    : (Array.isArray(value && value.tasks) ? value.tasks : [value]);
  return items
    .filter((item) => item != null)
    .map((item, i) => normalizeTask(item, i, options));
}

function summarizeAttachments(task) {
  const a = task && (task.attachments || task.files || task.inputs);
  if (!a) return "";
  if (Array.isArray(a)) {
    return "Attachments: " + a.map((x, i) => {
      if (typeof x === "string") return x;
      if (x && typeof x === "object") return x.name || x.path || x.url || ("attachment-" + (i + 1));
      return "attachment-" + (i + 1);
    }).slice(0, 20).join(", ");
  }
  if (typeof a === "object") return "Attachments: " + Object.keys(a).slice(0, 20).join(", ");
  return "Attachments: " + cleanText(a, 1000);
}

function checkerSpec(task) {
  return (task && (task.checker || task.grader)) || {};
}

function describeChecker(task, profile = taskProfileId(task)) {
  const checker = checkerSpec(task);
  if (checker && Object.keys(checker).length) {
    const kind = checker.kind || checker.type || "custom";
    return "checker=" + kind + (checker.field ? " field=" + checker.field : "");
  }
  if (task && (task.expected != null || task.label != null || task.labels != null)) return "checker=labelled expected answer";
  return PROFILE_CONTRACTS[profile].checker;
}

export function taskBriefFromProfile(task, options = {}) {
  if (!task) return "";
  if (typeof options.adapterBrief === "function") {
    try {
      const b = cleanText(options.adapterBrief(task), options.maxChars || 100000);
      if (b) return b;
    } catch {}
  }
  const profile = taskProfileId(task);
  if (profile === "arc" && typeof options.arcPrompt === "function") {
    try {
      const b = cleanText(options.arcPrompt(task), options.maxChars || 100000);
      if (b) return b;
    } catch {}
  }
  const body = cleanText(task.prompt || task.objective || task.question || task.description || task.input || task.id, options.maxChars || 100000);
  const attachments = summarizeAttachments(task);
  const checker = "Checker: " + describeChecker(task, profile);
  return [body, attachments, checker].filter(Boolean).join("\n\n");
}

export function concreteTaskTextFromProfile(task, options = {}) {
  if (!task) return "No task.";
  const profile = taskProfileId(task);
  if (profile === "arc") {
    return "ARC-AGI-2 task " + task.id + ". Solve it by producing a `def solve(grid)` an execution oracle will run.";
  }
  const contract = artifactContractForProfile(profile);
  const brief = taskBriefFromProfile(task, options);
  return [
    "Task profile " + profile + " task " + (task.id || "(unnamed)") + ".",
    "Deliverable: " + contract.description + ".",
    "Readiness/checker: " + contract.readiness + "; " + describeChecker(task, profile) + ".",
    brief,
  ].filter(Boolean).join("\n");
}

export function taskProfileRuntimeSummary(task, options = {}) {
  const profile = taskProfileId(task || "prompt");
  const contract = artifactContractForProfile(profile);
  const roles = (Array.isArray(options.rolePipeline) ? options.rolePipeline : [])
    .map((role) => String(role && (role.roleId || role.id || role) || "").trim())
    .filter(Boolean);
  return {
    protocol: TASK_PROFILE_PROTOCOL,
    profile,
    benchmark: normalizeTaskProfile((task && task.benchmark) || profile, profile),
    taskId: String(task && task.id || ""),
    source: String(options.source || "runtime"),
    artifactKind: contract.artifactKind,
    fields: [...contract.fields],
    readiness: contract.readiness,
    checker: describeChecker(task || { benchmark: profile }, profile),
    rolePipeline: roles,
  };
}

function stringConstraint(field) {
  return [
    { kind: "type", path: field, jsType: "string" },
    { kind: "format", path: field, pattern: /\S/ },
  ];
}

function tb2AnswerConstraints() {
  return [
    ...stringConstraint("answer"),
    {
      kind: "run",
      label: "tb2 answer must be a plausible final recreate script",
      run: (candidate) => ({
        ok: isLikelyTb2ScriptArtifact(candidate && candidate.answer),
        detail: "reject diagnostic/tool-chatter snippets; require a state-changing recreate script",
      }),
    },
  ];
}

export function acceptanceConstraintsForProfile(taskOrProfile, candidate = null) {
  const profile = taskProfileId(taskOrProfile);
  if (profile === "arc") return [
    { kind: "type", path: "code", jsType: "string" },
    { kind: "format", path: "code", pattern: /def\s+solve/ },
  ];
  if (profile === "swe") return [
    { kind: "type", path: "patch", jsType: "string" },
    { kind: "format", path: "patch", pattern: /diff --git|@@|^\+\+\+\s|^---\s/m, label: "patch must be a valid unified diff (contain @@ or ---/+++ headers)" }
  ];
  if (profile === "tb2") {
    if (candidate && candidate.workContainer != null && candidate.answer == null && candidate.patch == null) return stringConstraint("workContainer");
    if (candidate && candidate.tb2WorkContainer != null && candidate.answer == null && candidate.patch == null) return stringConstraint("tb2WorkContainer");
    if (candidate && candidate.patch != null && candidate.answer == null) return [
      { kind: "type", path: "patch", jsType: "string" },
      { kind: "format", path: "patch", pattern: /diff --git|@@|^\+\+\+\s|^---\s/m, label: "tb2 patch must be a unified diff" },
    ];
    return tb2AnswerConstraints();
  }
  if (profile === "prompt") {
    if (candidate && candidate.patch != null && candidate.answer == null) return stringConstraint("patch");
    if (candidate && candidate.code != null && candidate.answer == null) return stringConstraint("code");
    return stringConstraint("answer");
  }
  return stringConstraint("answer");
}

export function candidateHasGradableArtifact(taskOrProfile, candidates) {
  const profile = taskProfileId(taskOrProfile);
  const list = Array.isArray(candidates) ? candidates : [candidates];
  return list.some((c) => {
    if (!c || typeof c !== "object") return false;
    if (profile === "arc") return /def\s+solve\s*\(/.test(String(c.code || ""));
    if (profile === "swe") return c.patch != null && cleanText(c.patch, 100000).length > 0 && /diff --git|@@|^\+\+\+\s|^---\s/m.test(String(c.patch));
    if (profile === "tb2") return (c.answer != null && isLikelyTb2ScriptArtifact(c.answer)) || (c.patch != null && /diff --git|@@|^\+\+\+\s|^---\s/m.test(String(c.patch || ""))) || c.workContainer || c.tb2WorkContainer;
    if (profile === "prompt") return (c.answer != null && cleanText(c.answer, 100000)) || (c.patch != null && cleanText(c.patch, 100000)) || (c.code != null && cleanText(c.code, 100000));
    return c.answer != null && cleanText(c.answer, 100000).length > 0;
  });
}

function expectedValue(task) {
  const checker = checkerSpec(task);
  if (checker.expected != null) return checker.expected;
  if (checker.value != null) return checker.value;
  if (task.expected != null) return task.expected;
  if (task.label != null) return task.label;
  if (task.labels && typeof task.labels === "object" && task.labels.expected != null) return task.labels.expected;
  return undefined;
}

function candidateValue(task, cand) {
  const checker = checkerSpec(task);
  const field = checker.field || "answer";
  if (cand && cand[field] != null) return cand[field];
  if (cand && cand.answer != null) return cand.answer;
  if (cand && cand.patch != null) return cand.patch;
  if (cand && cand.code != null) return cand.code;
  return undefined;
}

function normalizeForCompare(value, { caseSensitive = false } = {}) {
  let s = typeof value === "string" ? value : JSON.stringify(value);
  s = String(s == null ? "" : s).trim().replace(/\s+/g, " ");
  return caseSensitive ? s : s.toLowerCase();
}

function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  return ak.length === bk.length && ak.every((k, i) => k === bk[i] && deepEqual(a[k], b[k]));
}

export function evaluateTaskChecker(task, candidates) {
  const profile = taskProfileId(task);
  const list = (Array.isArray(candidates) ? candidates : [candidates]).filter((c) => candidateHasGradableArtifact(task, c));
  if (!list.length) {
    return { ok: false, reason: "no gradeable candidate for profile " + profile };
  }
  const cand = list[list.length - 1];
  const got = candidateValue(task, cand);
  const checker = checkerSpec(task);
  const expected = expectedValue(task);
  const kind = cleanText(checker.kind || checker.type || (expected !== undefined ? "exact" : ""), 40).toLowerCase();
  if (!kind) {
    return { ok: false, skipped: true, reason: "prompt task has no checker; candidate captured for audit only", by: cand.by, answer: got };
  }
  let pass = false;
  let detail = "";
  try {
    if (kind === "regex" || kind === "pattern") {
      const pattern = checker.pattern != null ? checker.pattern : expected;
      const re = new RegExp(String(pattern));
      pass = re.test(String(got == null ? "" : got));
      detail = "regex " + re;
    } else if (kind === "json-eq" || kind === "json" || kind === "deep-eq") {
      pass = deepEqual(parseMaybeJson(got), parseMaybeJson(expected));
      detail = "json equality";
    } else if (kind === "includes" || kind === "contains") {
      pass = normalizeForCompare(got, checker).includes(normalizeForCompare(expected, checker));
      detail = "contains expected value";
    } else if (kind === "numeric" || kind === "number" || kind === "numeric-tolerance") {
      const gv = Number(String(got).match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/i)?.[0]);
      const ev = Number(expected);
      const tol = Number(checker.tolerance ?? checker.absTolerance ?? 0);
      pass = Number.isFinite(gv) && Number.isFinite(ev) && Math.abs(gv - ev) <= tol;
      detail = "numeric tolerance " + tol;
    } else {
      pass = normalizeForCompare(got, checker) === normalizeForCompare(expected, checker);
      detail = "exact normalized match";
    }
  } catch (e) {
    return { ok: false, reason: "checker error: " + String(e && e.message ? e.message : e).slice(0, 160), by: cand.by, answer: got };
  }
  return {
    ok: !!pass,
    reason: (pass ? "task checker pass: " : "task checker fail: ") + detail,
    by: cand.by,
    answer: got,
    expected,
    officialAligned: true,
    officialMetric: "task-profile-checker",
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass += 1; else { fail += 1; console.error("[task-profile-selftest] FAIL " + name); } };
  const tasks = loadTaskBundle({ tasks: [
    { prompt: "Say yes", expected: "yes" },
    { prompt: "Build a todo app" },
    { benchmark: "arc", id: "abc", train: [], test: [] },
  ] });
  ok("loads multiple tasks", tasks.length === 3);
  ok("infers labelled", tasks[0].benchmark === "labelled" && tasks[0].profile === "labelled");
  ok("infers prompt", tasks[1].benchmark === "prompt" && tasks[1].profile === "prompt");
  ok("keeps arc", tasks[2].benchmark === "arc" && tasks[2].profile === "arc");
  ok("arc candidate", candidateHasGradableArtifact(tasks[2], [{ code: "def solve(grid):\n    return grid" }]));
  ok("prompt patch candidate", candidateHasGradableArtifact(tasks[1], [{ patch: "--- a/x\n+++ b/x\n@@\n-a\n+b" }]));
  ok("tb2 work container candidate", candidateHasGradableArtifact("tb2", [{ workContainer: "omega-tb2-work-abc" }]));
  ok("tb2 work container gate path", acceptanceConstraintsForProfile("tb2", { workContainer: "omega-tb2-work-abc" })[0].path === "workContainer");
  ok("tb2 legacy work container gate path", acceptanceConstraintsForProfile("tb2", { tb2WorkContainer: "omega-tb2-work-abc" })[0].path === "tb2WorkContainer");
  ok("tb2 diagnostic answer is not gradable", !candidateHasGradableArtifact("tb2", [{ answer: "ls -la /app" }]));
  ok("tb2 recreate script answer is gradable", candidateHasGradableArtifact("tb2", [{ answer: "cat > /app/filter.py <<'PY'\nprint(1)\nPY" }]));
  ok("label checker pass", evaluateTaskChecker(tasks[0], [{ answer: "YES", by: "t" }]).ok === true);
  ok("label checker fail", evaluateTaskChecker(tasks[0], [{ answer: "no", by: "t" }]).ok === false);
  ok("prompt no checker skips", evaluateTaskChecker(tasks[1], [{ answer: "done", by: "t" }]).skipped === true);
  ok("text render includes profile", /Task profile prompt/.test(concreteTaskTextFromProfile(tasks[1])));
  const tb2Summary = taskProfileRuntimeSummary({ benchmark: "tb2", id: "hard" }, { rolePipeline: ["lead", { roleId: "test_runner" }], source: "selftest" });
  ok("runtime summary carries checker and roles", tb2Summary.profile === "tb2" && tb2Summary.artifactKind === "environment" && tb2Summary.rolePipeline.join("|") === "lead|test_runner");
  console.log("[task-profile-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
