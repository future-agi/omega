import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanOfficialWebArenaAnswer,
  detectOfficialWebArenaEvaluationSupport,
  evaluateOfficialWebArenaProgramHtml,
  evaluateOfficialWebArenaStringMatch,
  evaluateOfficialWebArenaTask,
  evaluateOfficialWebArenaVerifiedAgentResponse,
  evaluateWebArenaOfficialTask,
  isOfficialWebArenaEvaluationSupported,
  officialWebArenaExactMatch,
  officialWebArenaMustInclude,
  probeWebArenaOfficialEvaluator,
  readWebArena751GitLabState,
  webArenaOfficialEvaluatorSupport,
} from "./webarena-official-evaluator.mjs";

function verifiedRetrievalTask(overrides = {}) {
  return {
    id: "webarena-verified-example-r2",
    family: "webarena",
    eval: [{
      evaluator: "AgentResponseEvaluator",
      results_schema: { type: "array", items: { type: "string" } },
      expected: {
        task_type: "retrieve",
        status: "SUCCESS",
        retrieved_data: ["alpha@example.test", "beta@example.test"],
      },
      ordered: false,
    }],
    source: {
      dataset: "ServiceNow/webarena-verified",
      revision: "6473f72db5dcefc97b5725b59e734504edc28a21",
      sourceTaskId: 42,
    },
    ...overrides,
  };
}

const TASK_751_PROGRAM_HTML = [
  {
    url: "__GITLAB__/byteblaze/AGISite",
    locator: "document.querySelector('.visibility-icon').getAttribute('title')",
    required_contents: { must_include: ["Private"] },
  },
  {
    url: "__GITLAB__/byteblaze/AGISite",
    locator: "document.querySelector('.home-panel-description-markdown').outerText",
    required_contents: {
      must_include: [
        "Example Jekyll site using GitLab Pages: https://pages.gitlab.io/jekyll |OR| A Jekyll site that uses Netlify for CI/CD instead of GitLab, but still with all the other great GitLab features.",
      ],
    },
  },
  {
    url: "__GITLAB__/byteblaze/AGISite/-/project_members",
    locator: "",
    required_contents: { must_include: ["@Seirdy", "@vinta"] },
  },
];

function task751(overrides = {}) {
  return {
    id: "webarena-751",
    family: "webarena",
    eval: {
      eval_types: ["program_html"],
      reference_answers: null,
      program_html: structuredClone(TASK_751_PROGRAM_HTML),
    },
    webarena: { sourceTask: { task_id: 751 } },
    ...overrides,
  };
}

function stateSpawn(state, calls = []) {
  return (command, args, options) => {
    calls.push({ command, args, options });
    return {
      status: 0,
      stdout: `${JSON.stringify(state)}\n`,
      stderr: "",
    };
  };
}

test("WebArena answer primitives implement trim, paired quote removal, and lowercase semantics", () => {
  assert.equal(cleanOfficialWebArenaAnswer('  "MiXeD Value"  '), "mixed value");
  assert.equal(cleanOfficialWebArenaAnswer(" 'MiXeD Value' "), "mixed value");
  assert.equal(cleanOfficialWebArenaAnswer("'not paired\""), "'not paired\"");
  assert.equal(officialWebArenaExactMatch("Expected", ' "EXPECTED" '), true);
  assert.equal(officialWebArenaMustInclude("Needle", "A NEEDLE here"), true);
  assert.equal(officialWebArenaMustInclude("0", "10", { tokenize: true }), false);
  assert.equal(officialWebArenaMustInclude("0", "0 items", { tokenize: true }), true);
});

test("WebArena-Verified plain string-array retrieval uses the official JSON envelope and unordered exact data", () => {
  const task = verifiedRetrievalTask();
  const answer = [
    "```json",
    JSON.stringify({
      task_type: "RETRIEVE",
      status: "success",
      retrieved_data: ["BETA@EXAMPLE.TEST", "alpha@example.test"],
      error_details: null,
    }),
    "```",
  ].join("\n");
  const evaluated = evaluateOfficialWebArenaVerifiedAgentResponse({ task, answer });
  assert.equal(evaluated.pass, true);
  assert.deepEqual(evaluated.checks.map(({ id, pass }) => ({ id, pass })), [
    { id: "response_is_json_object", pass: true },
    { id: "task_type", pass: true },
    { id: "status", pass: true },
    { id: "retrieved_data", pass: true },
  ]);
  assert.equal(JSON.stringify(evaluated).includes("alpha@example.test"), false);

  const official = evaluateOfficialWebArenaTask({ task, answer });
  assert.equal(official.kind, "webarena-verified-official-evaluation/v1");
  assert.equal(official.pass, true);
  assert.equal(official.source.includes("ServiceNow/webarena-verified@"), true);

  const extra = evaluateOfficialWebArenaVerifiedAgentResponse({
    task,
    answer: JSON.stringify({
      task_type: "RETRIEVE",
      status: "SUCCESS",
      retrieved_data: ["alpha@example.test", "beta@example.test", "extra@example.test"],
    }),
  });
  assert.equal(extra.pass, false, "extra retrieved values fail exact unordered comparison");
});

test("WebArena-Verified support fails closed for network/state evaluators and formatted schemas", () => {
  const unpinned = verifiedRetrievalTask({
    source: { dataset: "ServiceNow/webarena-verified", revision: "moving-main", sourceTaskId: 42 },
  });
  assert.equal(detectOfficialWebArenaEvaluationSupport(unpinned).supported, false);

  const networkTask = verifiedRetrievalTask({
    eval: [
      ...verifiedRetrievalTask().eval,
      { evaluator: "NetworkEventEvaluator", expected: [] },
    ],
  });
  assert.equal(detectOfficialWebArenaEvaluationSupport(networkTask).supported, false);

  const formattedTask = verifiedRetrievalTask();
  formattedTask.eval[0].results_schema.items.format = "url";
  assert.equal(detectOfficialWebArenaEvaluationSupport(formattedTask).supported, false);
  const malformed = evaluateOfficialWebArenaTask({ task: verifiedRetrievalTask(), answer: "plain prose" });
  assert.equal(malformed.pass, false);
  assert.equal(malformed.checks[0].id, "response_is_json_object");
});

test("generic string_match multiplies exact_match and every must_include check without exposing references", () => {
  const passing = evaluateOfficialWebArenaStringMatch({
    answer: '  "Status: READY"  ',
    referenceAnswers: {
      exact_match: "status: ready",
      must_include: ["STATUS", "ready"],
    },
  });
  assert.equal(passing.required, true);
  assert.equal(passing.pass, true);
  assert.deepEqual(passing.checks.map(({ id, pass }) => ({ id, pass })), [
    { id: "exact_match", pass: true },
    { id: "must_include_1", pass: true },
    { id: "must_include_2", pass: true },
  ]);
  assert.equal(JSON.stringify(passing).includes("Status: READY"), false);

  const failing = evaluateOfficialWebArenaStringMatch({
    answer: "alpha only",
    referenceAnswers: { must_include: ["alpha", "beta"] },
  });
  assert.equal(failing.pass, false);
  assert.deepEqual(failing.checks.map((check) => check.pass), [true, false]);
});

test("string_match support and evaluation reject fuzzy, malformed, and unknown combinations fail-closed", () => {
  const cases = [
    { exact_match: "ok", fuzzy_match: ["ok"] },
    { must_exclude: ["no"] },
    { exact_match: ["not a string"] },
    { must_include: [] },
  ];
  for (const referenceAnswers of cases) {
    const task = {
      id: "webarena-test",
      family: "webarena",
      eval: { eval_types: ["string_match"], reference_answers: referenceAnswers },
    };
    assert.equal(isOfficialWebArenaEvaluationSupported(task), false);
    const evaluated = evaluateOfficialWebArenaTask({ task, answer: "ok" });
    assert.equal(evaluated.required, true);
    assert.equal(evaluated.pass, false);
    assert.equal(evaluated.evidence.failClosed, true);
  }
});

test("support detection accepts generic official string_match and exact canonical task 751 metadata", () => {
  const stringTask = {
    id: "webarena-65",
    family: "webarena",
    eval: { eval_types: ["string_match"], reference_answers: { must_include: ["answer"] } },
  };
  assert.equal(detectOfficialWebArenaEvaluationSupport(stringTask).supported, true);
  assert.deepEqual(
    (({ supported, kind, requiredFactorySites }) => ({ supported, kind, requiredFactorySites }))(
      webArenaOfficialEvaluatorSupport(task751()),
    ),
    { supported: true, kind: "webarena-751-gitlab-state", requiredFactorySites: ["gitlab"] },
  );

  const unknownProgram = task751({ id: "webarena-752" });
  assert.equal(detectOfficialWebArenaEvaluationSupport(unknownProgram).supported, false);
  const alteredMetadata = task751();
  alteredMetadata.eval.program_html[0].required_contents.must_include = ["Public"];
  assert.equal(detectOfficialWebArenaEvaluationSupport(alteredMetadata).supported, false);
  const unknownType = { ...stringTask, eval: { ...stringTask.eval, eval_types: ["url_match"] } };
  assert.equal(detectOfficialWebArenaEvaluationSupport(unknownType).supported, false);
});

test("stable readiness probe validates string config and harmless GitLab PSQL access", () => {
  const stringTask = {
    id: "webarena-string",
    family: "webarena",
    eval: { eval_types: ["string_match"], reference_answers: { exact_match: "hidden" } },
  };
  const configProbe = probeWebArenaOfficialEvaluator(stringTask, null, {
    spawn: () => assert.fail("string_match readiness must not execute a host query"),
  });
  assert.equal(configProbe.ok, true);
  assert.equal(configProbe.evidence.hostQueryRequired, false);

  const calls = [];
  const gitlabProbe = probeWebArenaOfficialEvaluator(
    task751(),
    { oracle: { container: "gitlab-private-751" } },
    {
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return {
          status: 0,
          stdout: '{"psql":true,"projectsReadable":true}\n',
          stderr: "",
        };
      },
    },
  );
  assert.equal(gitlabProbe.ok, true);
  assert.equal(gitlabProbe.evidence.querySucceeded, true);
  assert.deepEqual(calls[0].args.slice(0, 5), ["exec", "-u", "gitlab-psql", "gitlab-private-751", "/opt/gitlab/embedded/bin/psql"]);
  assert.deepEqual(calls[0].args.slice(5, 7), ["-h", "/var/opt/gitlab/postgresql"]);
  const sql = calls[0].args.at(-1);
  assert.match(sql, /to_regclass\('public\.projects'\)/u);
  assert.doesNotMatch(sql, /AGISite|Seirdy|vinta|Jekyll/u);
});

test("task 751 reads the host-private GitLab database through injected docker exec", () => {
  const calls = [];
  const oracle = readWebArena751GitLabState({
    container: "gitlab-private-751",
    spawn: stateSpawn({
      projectExists: true,
      visibilityPrivate: true,
      jekyllTemplate: true,
      requiredMembersPresent: 2,
      requiredMemberCount: 2,
    }, calls),
  });
  assert.equal(oracle.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "docker");
  assert.deepEqual(calls[0].args.slice(0, 5), ["exec", "-u", "gitlab-psql", "gitlab-private-751", "/opt/gitlab/embedded/bin/psql"]);
  assert.deepEqual(calls[0].args.slice(5, 10), [
    "-h",
    "/var/opt/gitlab/postgresql",
    "-d",
    "gitlabhq_production",
    "-X",
  ]);
  const sql = calls[0].args.at(-1);
  assert.match(sql, /JOIN namespaces/u);
  assert.match(sql, /JOIN members/u);
  assert.match(sql, /JOIN users/u);
  assert.match(sql, /visibility_level = 0/u);
  assert.match(sql, /namespaces\.path = 'byteblaze'/u);
  assert.match(sql, /projects\.path = 'AGISite'/u);
  assert.equal(calls[0].options.encoding, "utf8");
});

test("canonical task 751 passes only when every official state condition passes", () => {
  const passing = evaluateOfficialWebArenaProgramHtml({
    task: task751(),
    container: "gitlab-private-751",
    spawn: stateSpawn({
      projectExists: true,
      visibilityPrivate: true,
      jekyllTemplate: true,
      requiredMembersPresent: 2,
      requiredMemberCount: 2,
    }),
  });
  assert.equal(passing.required, true);
  assert.equal(passing.pass, true);
  assert.deepEqual(passing.checks.map(({ id, pass }) => ({ id, pass })), [
    { id: "project_exists", pass: true },
    { id: "private_visibility", pass: true },
    { id: "jekyll_template_description", pass: true },
    { id: "required_members_exist", pass: true },
  ]);
  assert.equal(passing.source.includes("task_id=751"), true);
  assert.equal(JSON.stringify(passing).includes("Seirdy"), false);
  assert.equal(JSON.stringify(passing).includes("pages.gitlab.io"), false);

  for (const state of [
    { projectExists: false, visibilityPrivate: false, jekyllTemplate: false, requiredMembersPresent: 0, requiredMemberCount: 2 },
    { projectExists: true, visibilityPrivate: false, jekyllTemplate: true, requiredMembersPresent: 2, requiredMemberCount: 2 },
    { projectExists: true, visibilityPrivate: true, jekyllTemplate: false, requiredMembersPresent: 2, requiredMemberCount: 2 },
    { projectExists: true, visibilityPrivate: true, jekyllTemplate: true, requiredMembersPresent: 1, requiredMemberCount: 2 },
  ]) {
    const evaluated = evaluateOfficialWebArenaTask({
      task: task751(),
      lease: { oracle: { container: "gitlab-private-751" } },
      spawn: stateSpawn(state),
    });
    assert.equal(evaluated.pass, false);
  }

  const stableEvaluation = evaluateWebArenaOfficialTask(
    { task: task751(), lease: { oracle: { container: "gitlab-private-751" } }, answer: "full extracted answer" },
    {
      spawn: stateSpawn({
        projectExists: true,
        visibilityPrivate: true,
        jekyllTemplate: true,
        requiredMembersPresent: 2,
        requiredMemberCount: 2,
      }),
    },
  );
  assert.equal(stableEvaluation.pass, true);
});

test("program_html oracle failures and unknown tasks fail closed with structured evidence", () => {
  const failedRun = evaluateOfficialWebArenaProgramHtml({
    task: task751(),
    container: "gitlab-private-751",
    spawn: () => ({ status: 1, stdout: "", stderr: "container unavailable" }),
  });
  assert.equal(failedRun.required, true);
  assert.equal(failedRun.pass, false);
  assert.equal(failedRun.checks[0].id, "host_private_gitlab_state_readable");
  assert.equal(failedRun.evidence.querySucceeded, false);

  const unknown = evaluateOfficialWebArenaProgramHtml({
    task: {
      id: "webarena-999",
      family: "webarena",
      eval: { eval_types: ["program_html"], program_html: [] },
    },
    container: "unused",
    spawn: () => assert.fail("unknown program_html must not execute a host query"),
  });
  assert.equal(unknown.pass, false);
  assert.equal(unknown.evidence.failClosed, true);
});
