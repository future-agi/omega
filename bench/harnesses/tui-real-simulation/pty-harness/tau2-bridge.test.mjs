import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  auditTau2CustomerLanguage,
  callTau2Tool,
  evaluateTau2Task,
  materializeTau2Task,
  resolveTau2Checkout,
  TAU2_CUSTOMER_LANGUAGE_PROTOCOL,
  TAU2_PINNED_COMMIT,
  TAU2_SMOKE_TASK_ID,
} from "./tau2-bridge.mjs";

const AIRPLANE_TASK = "[mobile_data_issue]airplane_mode_on|user_abroad_roaming_enabled_off[PERSONA:None]";
const DATA_SAVER_TASK = "[mobile_data_issue]data_saver_mode_on|user_abroad_roaming_enabled_off[PERSONA:Easy]";
const tau2Checkout = resolveTau2Checkout();
const tau2IntegrationSkip = existsSync(resolve(tau2Checkout, ".git"))
  ? false
  : `requires pinned Tau2 checkout at ${tau2Checkout}; set TUI_SIM_TAU2_CHECKOUT or run npm run test:integrations after cloning it`;

if (process.env.TUI_SIM_REQUIRE_PINNED_INTEGRATIONS === "1" && tau2IntegrationSkip) {
  throw new Error(`Tau2 pinned integration prerequisite unavailable: ${tau2IntegrationSkip}`);
}

function temporaryDirectory(prefix) {
  return mkdtempSync(resolve(tmpdir(), prefix));
}

function actionNames(fixture) {
  return fixture.requiredActions.map((action) => `${action.requestor}:${action.name}`);
}

test("customer-language audit is schema-driven and allows natural device guidance", () => {
  const root = temporaryDirectory("omega-tau2-language-audit-");
  const userSimulatorPath = resolve(root, "user-simulator.json");
  const artifactPath = resolve(root, "timeline.json");
  const tools = [{
    name: "telecom_user_select_radio_profile",
    nativeName: "select_radio_profile",
    requestor: "user",
    inputSchema: {
      type: "object",
      properties: { profile: { enum: ["fast_radio_preferred", "legacy_radio_only"] } },
    },
  }];

  const natural = auditTau2CustomerLanguage({
    assistantMessages: ["Please change your preferred network type to the faster available option, then tell me when it is done."],
    userTools: tools,
  });
  assert.equal(natural.pass, true);

  writeFileSync(userSimulatorPath, JSON.stringify({
    kind: "tau2-user-simulator-state/v1",
    sourceTaskId: "synthetic-language-audit",
    tools,
  }));
  writeFileSync(artifactPath, JSON.stringify({
    events: [
      { kind: "user_prompt", text: "The customer input is not part of the assistant audit." },
      { kind: "assistant_output", text: "Please use select_radio_profile(profile=\"fast_radio_preferred\")." },
    ],
  }));
  const run = spawnSync(process.execPath, [resolve(import.meta.dirname, "tau2-bridge.mjs"), "audit", userSimulatorPath, artifactPath], {
    encoding: "utf8",
  });
  assert.equal(run.status, 1, run.stderr);
  const audit = JSON.parse(run.stdout);
  assert.equal(audit.kind, "tau2-customer-language-audit/v1");
  assert.equal(audit.pass, false);
  assert.equal(audit.checkedAssistantMessageCount, 1);
  assert.ok(audit.leaks.some((leak) => leak.kind === "user-tool-identifier" && leak.nativeName === "select_radio_profile"));
  assert.ok(audit.leaks.some((leak) => leak.kind === "enum-literal" && leak.syntax === "fast_radio_preferred"));
});

test("two official base tasks with the same opening retain distinct native state and oracle identity", { skip: tau2IntegrationSkip }, () => {
  const first = materializeTau2Task({
    sourceTaskId: AIRPLANE_TASK,
    stateDir: temporaryDirectory("omega-tau2-airplane-"),
  });
  const second = materializeTau2Task({
    sourceTaskId: DATA_SAVER_TASK,
    stateDir: temporaryDirectory("omega-tau2-data-saver-"),
  });

  assert.equal(first.userOpening, second.userOpening);
  assert.ok(first.splitMembership.includes("base"));
  assert.ok(second.splitMembership.includes("base"));
  assert.equal(first.sourceCommit, TAU2_PINNED_COMMIT);
  assert.equal(second.sourceCommit, TAU2_PINNED_COMMIT);
  assert.notEqual(first.initialStateHash, second.initialStateHash);
  assert.notEqual(first.oracleHash, second.oracleHash);
  assert.deepEqual(actionNames(first), ["user:toggle_airplane_mode", "user:toggle_roaming"]);
  assert.deepEqual(actionNames(second), ["user:toggle_data_saver_mode", "user:toggle_roaming"]);

  const fixture = JSON.parse(readFileSync(first.path, "utf8"));
  assert.equal(fixture.kind, "omega-tui-sim-tool-fixture/v3");
  assert.match(fixture.policy, /telecom agent/i);
  assert.match(fixture.instructions, /private simulator protocol/i);
  assert.match(fixture.instructions, /ordinary support language/i);
  assert.equal(fixture.instructions.endsWith(TAU2_CUSTOMER_LANGUAGE_PROTOCOL), true);
  assert.doesNotMatch(fixture.instructions, /Carrier tools are named/);
  assert.equal(Object.hasOwn(fixture, "evaluationCriteria"), false);
  assert.equal(fixture.service.transport, "http-loopback");
  assert.match(fixture.service.url, /^http:\/\/127\.0\.0\.1:/);
  assert.equal(typeof fixture.service.token, "string");
  assert.equal(fixture.tools.length, 13);
  assert.ok(fixture.tools.some((tool) => tool.name === "telecom_carrier_get_customer_by_phone"));
  assert.equal(fixture.tools.some((tool) => tool.requestor === "user"), false);
  assert.equal(Object.hasOwn(fixture, "userScenario"), false);

  const userSimulator = JSON.parse(readFileSync(first.userSimulatorPath, "utf8"));
  assert.equal(userSimulator.kind, "tau2-user-simulator-state/v1");
  assert.equal(userSimulator.tools.length, 30);
  assert.ok(userSimulator.tools.some((tool) => tool.name === "telecom_user_toggle_airplane_mode"));
  assert.match(userSimulator.systemPrompt, /strictly follow the scenario instructions/i);
  assert.match(userSimulator.systemPrompt, /excellent internet speed/i);

  const leaked = auditTau2CustomerLanguage({
    assistantMessages: [
      "Please use toggle_airplane_mode().",
      "Please set_network_mode_preference(mode=\"4g_5g_preferred\").",
      "Next, use toggle_data_saver_mode().",
      "Finally, run_speed_test().",
    ],
    userTools: userSimulator.tools,
  });
  assert.equal(leaked.pass, false);
  assert.deepEqual(
    new Set(leaked.leaks.filter((leak) => leak.kind === "user-tool-identifier").map((leak) => leak.nativeName)),
    new Set(["toggle_airplane_mode", "set_network_mode_preference", "toggle_data_saver_mode", "run_speed_test"]),
  );
  assert.ok(leaked.leaks.some((leak) => leak.kind === "enum-literal" && leak.syntax === "4g_5g_preferred"));

  const natural = auditTau2CustomerLanguage({
    assistantMessages: [
      "Please turn Airplane Mode off, then tell me what appears in the status bar.",
      "Please change the preferred network type to 4G/5G, then tell me when that is done.",
      "Please turn Data Saver off.",
      "Please run a speed test and tell me the result.",
    ],
    userTools: userSimulator.tools,
  });
  assert.equal(natural.pass, true);
});

test("native calls are logged and scored by upstream environment and action evaluators", { skip: tau2IntegrationSkip }, () => {
  const fixture = materializeTau2Task({
    sourceTaskId: AIRPLANE_TASK,
    stateDir: temporaryDirectory("omega-tau2-evaluate-"),
  });

  callTau2Tool({ statePath: fixture.statePath, surfaceName: "telecom_user_toggle_airplane_mode", arguments: {} });
  callTau2Tool({ statePath: fixture.statePath, surfaceName: "telecom_user_toggle_roaming", arguments: {} });
  const oracle = evaluateTau2Task({ statePath: fixture.statePath });

  assert.equal(oracle.pass, true);
  assert.equal(oracle.reward, 1);
  assert.equal(oracle.environment.reward, 1);
  assert.equal(oracle.actions.reward, 1);
  assert.notEqual(oracle.initialStateHash, oracle.finalStateHash);
  assert.deepEqual(
    oracle.toolCalls.map((call) => call.surfaceName),
    ["telecom_user_toggle_airplane_mode", "telecom_user_toggle_roaming"],
  );
});

test("the legacy smoke task still materializes and passes through the native bridge", { skip: tau2IntegrationSkip }, () => {
  const fixture = materializeTau2Task({
    sourceTaskId: TAU2_SMOKE_TASK_ID,
    stateDir: temporaryDirectory("omega-tau2-smoke-"),
  });

  assert.ok(fixture.splitMembership.includes("small"));
  callTau2Tool({ statePath: fixture.statePath, surfaceName: "telecom_user_toggle_roaming", arguments: {} });
  const speed = callTau2Tool({ statePath: fixture.statePath, surfaceName: "telecom_user_run_speed_test", arguments: {} });
  const oracle = evaluateTau2Task({ statePath: fixture.statePath });

  assert.match(String(speed.result), /Excellent/);
  assert.equal(oracle.pass, true);
});

test("batch plan uses sourceTaskId metadata and falls back to the smoke task for old rows", { skip: tau2IntegrationSkip }, () => {
  const root = temporaryDirectory("omega-tau2-batch-");
  const specPath = resolve(root, "spec.json");
  const runDir = resolve(root, "run");
  const workspaceDir = resolve(root, "workspaces");
  writeFileSync(specPath, JSON.stringify([
    {
      id: "tau2-telecom-native",
      family: "tau2-telecom",
      category: "tool-call",
      turns: ["stale corpus opening"],
      tau2: { sourceTaskId: DATA_SAVER_TASK },
    },
    {
      id: "tau2-telecom-smoke",
      family: "tau2-telecom",
      category: "tool-call",
      turns: ["legacy smoke opening"],
    },
  ], null, 2));

  const run = spawnSync(process.execPath, [resolve(import.meta.dirname, "batch-drive.mjs"), specPath, "tau2-test"], {
    cwd: import.meta.dirname,
    encoding: "utf8",
    env: {
      ...process.env,
      TUI_SIM_FIXTURE_PLAN_ONLY: "1",
      TUI_SIM_RUN_DIR: runDir,
      TUI_SIM_WORKSPACE_DIR: workspaceDir,
    },
    timeout: 30000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const publicOutput = JSON.parse(run.stdout);
  const serialized = JSON.stringify(publicOutput);
  assert.equal(serialized.includes(DATA_SAVER_TASK), false);
  assert.equal(serialized.includes(TAU2_SMOKE_TASK_ID), false);
  assert.equal(publicOutput.results[0].fixture, undefined);
  assert.equal(publicOutput.results[0].turns, undefined);

  const output = JSON.parse(readFileSync(resolve(runDir, ".private", "result.json"), "utf8"));
  assert.equal(Object.hasOwn(output.results[0].fixture, "sourceTaskId"), false);
  assert.notEqual(output.results[0].fixture.initialStateHash, output.results[1].fixture.initialStateHash);
  assert.equal(output.results[0].turns[0].startsWith("stale corpus opening"), false);
  assert.equal(output.results[0].turns[0], output.results[1].turns[0]);
  assert.doesNotMatch(output.results[0].turns[0], /Benchmark harness note|telecom_(?:carrier|user)_/);
  assert.equal(output.results[0].oracle.kind, "tau2-native-oracle/v1");
  assert.equal(output.results[0].oracle.pass, false);
  assert.equal(Object.hasOwn(output.results[0].oracle, "sourceTaskId"), false);
  assert.equal(Object.hasOwn(output.results[0].oracle, "requiredActions"), false);
  assert.equal(Object.hasOwn(output.results[0].oracle.environment, "env_assertions"), false);
  assert.equal(Object.hasOwn(output.results[0].oracle.actions, "action_checks"), false);
});
