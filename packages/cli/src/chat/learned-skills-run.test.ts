/**
 * SW-TOOLS-11 repair (verify of SOC-F2-chat-forge-b, HIGH-1 to HIGH-3, LOW-3 and LOW-7): `omega run` in a directory
 * whose learning stores hold an applied skill changes nothing else about the run.
 * - A spec with no `tools` field keeps every registered tool and gains load_skill (it lost them all at 269532562).
 * - A `--durable` run loads none, so the spec it stores never names load_skill, and `omega worker` drains a queued run
 *   (the worker failed it at 269532562: "No tool is registered for 'load_skill'").
 * - A contract policy that would refuse load_skill gets none, and the run passes as before (exit 1 at 269532562). Since
 *   ruling 330 (5) load_skill is low-risk and read-only: a policy requiring approval at "low", or `maxRisk: "none"`,
 *   refuses it; the built-in policies (development, release, enterprise = --strict) do not.
 * - A run that already has a tool named load_skill, and a store file that does not parse, are named on the line.
 * Scripted OpenAI-compatible model on 127.0.0.1 (gateway backend) or the echo model; fresh HOME, OMEGA_HOME and
 * OMEGA_BRAIN_DIR; no other network.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OMEGA_AGENT_CONTRACT_POLICIES, ToolRegistry, type AgentSpec } from "@omega/core";
import { main as cliMain } from "../cli-main.js";
import { learningCommand } from "../learning-command.js";
import { freshChatRoot, startScriptedModel, type ChatForgeSandboxRoot, type ScriptedModel } from "./chat-forge-scripted.test-helper.js";
import { LOAD_SKILL_TOOL_NAME, applyLearnedSkillsToRunSpec, contractPolicyRefusal, createLoadSkillTool, loadLearnedSkillSet } from "./learned-skills-loader.js";
import { readStoreJsonSync } from "../../../../scripts/lib/store-text.mjs";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

/** A fresh chat root whose project the operator trusted: a directory with no trust decision is reduced and loads no stored skill. */
function trustedChatRoot(prefix: string): ChatForgeSandboxRoot {
  const root = freshChatRoot(prefix);
  recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
  return root;
}

const SKILL_BODY = "List merged PRs since the last tag; group them by area; write one line each.";
const INDEX_LINE = "- release-notes (learned skill): Draft release notes from merged pull requests";

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

async function setup(prefix: string): Promise<{ root: ChatForgeSandboxRoot; model: ScriptedModel }> {
  const root = trustedChatRoot(prefix);
  disposers.push(() => root.dispose());
  const model = await startScriptedModel(() => ({ text: "ok" }));
  disposers.push(() => model.close());
  return { root, model };
}

/** Process 1: `omega learning queue-reviews`, `review-approve` and `review-apply` admit one learned skill. */
async function admitOneSkill(project: string): Promise<void> {
  const omega = path.join(project, ".omega");
  mkdirSync(omega, { recursive: true });
  const file = path.join(project, "materialized.json");
  writeFileSync(file, JSON.stringify({
    id: "mat_run", planId: "plan_run", agentId: "support-bot", learningItemId: "item_run", risk: "medium", gates: [], summary: {},
    records: [{ itemId: "release-notes:skill-candidate", planItemKind: "skill_candidate", artifactKind: "skill_candidate", status: "drafted", payload: { name: "release-notes", description: "Draft release notes from merged pull requests", instructions: SKILL_BODY } }]
  }));
  const out: string[] = [];
  const learning = async (...args: string[]): Promise<Record<string, unknown>> => {
    out.length = 0;
    const stores = ["--review-store", path.join(omega, "learning-reviews.json"), "--runbook-store", path.join(omega, "learning-runbooks.json"), "--skill-store", path.join(omega, "learning-skills.json")];
    expect(await learningCommand([...args, ...stores, "--json"], { stdout: { write: (text: string) => { out.push(text); return true; } } })).toBe(0);
    return JSON.parse(out.join("")) as Record<string, unknown>;
  };
  const [review] = (await learning("queue-reviews", file)).reviews as { id: string }[];
  await learning("review-approve", review!.id, "--reviewer-id", "support-lead");
  expect(((await learning("review-apply", review!.id, "--applied-by", "support-lead")).application as { status: string }).status).toBe("applied");
}

interface CliResult { readonly code: number; readonly stdout: string; readonly stderr: string; readonly error?: string }

/** One `omega` invocation in the project, as the bin runs it: its own tool registry, stdout and stderr captured. */
async function omega(root: ChatForgeSandboxRoot, model: ScriptedModel, argv: string[]): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; });
  const cwd = process.cwd();
  const prior = { ...process.env };
  Object.assign(process.env, model.env, { OMEGA_NO_UPDATE_CHECK: "1" });
  process.chdir(root.project);
  let error: string | undefined;
  let code = 0;
  try {
    process.exitCode = undefined;
    await cliMain(argv);
    code = typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    code = 1;
  } finally {
    process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
    Object.assign(process.env, prior);
    stdout.mockRestore();
    stderr.mockRestore();
    process.exitCode = undefined;
  }
  return { code, stdout: out.join(""), stderr: err.join(""), ...(error !== undefined ? { error } : {}) };
}

const spec = (project: string, file: string, fields: Partial<AgentSpec>): string => {
  writeFileSync(path.join(project, file), JSON.stringify({ id: "support-bot", name: "Support bot", instructions: "Answer from your tools.", model: "scripted-model", ...fields }));
  return file;
};
const gatewayRun = (file: string, ...extra: string[]): string[] => ["run", "--spec", file, "--input", "Which tools do you have?", "--backend", "gateway", "--model", "scripted-model", ...extra];

describe("omega run keeps a spec's tools when learned skills load (HIGH-1)", () => {
  it("a spec with no tools field keeps every registered tool and gains load_skill and the index", async () => {
    const { root, model } = await setup("sw11r-absent-");
    await admitOneSkill(root.project);
    const result = await omega(root, model, gatewayRun(spec(root.project, "absent.agent.json", {})));
    expect(result.error).toBeUndefined();
    const first = model.log[0]!.request;
    expect(first.tools).toContain("remember");
    expect(first.tools).toContain(LOAD_SKILL_TOOL_NAME);
    expect(first.system).toContain(INDEX_LINE);
    expect(result.stderr).toContain("omega run: Stored skills: 1 loaded for load_skill (release-notes).");
  }, 120_000);

  it("control: a spec that lists its tools gets load_skill appended, and nothing else", async () => {
    const { root, model } = await setup("sw11r-named-");
    await admitOneSkill(root.project);
    await omega(root, model, gatewayRun(spec(root.project, "named.agent.json", { tools: ["remember"] })));
    expect(model.log[0]!.request.tools).toEqual(["remember", LOAD_SKILL_TOOL_NAME]);
  }, 120_000);
});

describe("a --durable run loads none, so omega worker can run what it stored (HIGH-2)", () => {
  it("omega run --durable --queued, then omega worker: the run succeeds, and the stored spec names no load_skill", async () => {
    const { root, model } = await setup("sw11r-durable-");
    await admitOneSkill(root.project);
    const file = spec(root.project, "echo.agent.json", { model: "echo", tools: ["remember"] });
    const submit = await omega(root, model, ["run", "--spec", file, "--input", "hello", "--durable", "--queued", "--run-store", ".omega/runs.json", "--json"]);
    expect(submit.error).toBeUndefined();
    const stored = JSON.stringify(readStoreJsonSync(path.join(root.project, ".omega", "runs.json")));
    const worker = await omega(root, model, ["worker", "--run-store", ".omega/runs.json", "--json"]);
    expect(worker.error).toBeUndefined();
    const runs = (JSON.parse(worker.stdout) as { worker: { runs: { status: string; error?: string }[] } }).worker.runs;
    expect(runs.map((run) => `${run.status}${run.error ? `: ${run.error}` : ""}`)).toEqual(["succeeded"]);
    expect(worker.code).toBe(0);
    expect(stored).not.toContain(LOAD_SKILL_TOOL_NAME);
    expect(stored).not.toContain("# Learned skills");
    expect(submit.stderr).toContain("omega run: Stored skills: none loaded (1 admitted). a --durable run is stored, and omega worker");
  }, 120_000);

  it("omega run --durable (run now) loads none either, and succeeds", async () => {
    const { root, model } = await setup("sw11r-durable-now-");
    await admitOneSkill(root.project);
    const result = await omega(root, model, ["run", "--spec", spec(root.project, "echo.agent.json", { model: "echo", tools: ["remember"] }), "--input", "hello", "--durable", "--run-store", ".omega/runs.json"]);
    expect(result.error).toBeUndefined();
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Stored skills: none loaded (1 admitted). a --durable run is stored");
  }, 120_000);
});

describe("a contract policy that would refuse load_skill gets none, and the run passes as before (HIGH-3)", () => {
  it("--policy-file requiring approval at low: no load_skill, no index, exit 0, and the line names the policy", async () => {
    const { root, model } = await setup("sw11r-policy-");
    await admitOneSkill(root.project);
    writeFileSync(path.join(root.project, "policy.json"), JSON.stringify({ id: "approvals", requireApprovalAtOrAbove: "low" }));
    const result = await omega(root, model, gatewayRun(spec(root.project, "named.agent.json", { tools: ["remember"] }), "--policy-file", "policy.json"));
    expect(result.error).toBeUndefined();
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("ok");
    const first = model.log[0]!.request;
    expect(first.tools).toEqual(["remember"]);
    expect(first.system).not.toContain("# Learned skills");
    expect(result.stderr).toContain("omega run: Stored skills: none loaded (1 admitted). the contract policy 'approvals' refuses load_skill (policy.approval_missing: Tool 'load_skill' has low risk and must require approval at or above low).\n");
  }, 120_000);

  it("control: a policy that allows a low-risk tool without approval still gets them", async () => {
    const { root, model } = await setup("sw11r-policy-ok-");
    await admitOneSkill(root.project);
    writeFileSync(path.join(root.project, "policy.json"), JSON.stringify({ id: "medium-up", requireApprovalAtOrAbove: "medium" }));
    const result = await omega(root, model, gatewayRun(spec(root.project, "named.agent.json", { tools: ["remember"] }), "--policy-file", "policy.json"));
    expect(result.code).toBe(0);
    expect(model.log[0]!.request.tools).toEqual(["remember", LOAD_SKILL_TOOL_NAME]);
    expect(result.stderr).toContain("omega run: Stored skills: 1 loaded for load_skill (release-notes).");
  }, 120_000);

  it("the built-in policies (development, release, enterprise = --strict) do not refuse load_skill; approval at low and maxRisk none do", () => {
    const tool = createLoadSkillTool([{ name: "x", kind: "learned skill", description: "d", body: "b", source: "s", admission: "a" }]);
    const agent: AgentSpec = { id: "a", name: "A", instructions: "i", model: "echo" };
    expect(contractPolicyRefusal(OMEGA_AGENT_CONTRACT_POLICIES.enterprise, tool, agent)).toBeUndefined();
    expect(contractPolicyRefusal(OMEGA_AGENT_CONTRACT_POLICIES.development, tool, agent)).toBeUndefined();
    expect(contractPolicyRefusal(OMEGA_AGENT_CONTRACT_POLICIES.release, tool, agent)).toBeUndefined();
    expect(contractPolicyRefusal({ id: "approve-all", requireApprovalAtOrAbove: "low" }, tool, agent)).toBe("the contract policy 'approve-all' refuses load_skill (policy.approval_missing: Tool 'load_skill' has low risk and must require approval at or above low)");
    const none = contractPolicyRefusal({ id: "none", maxRisk: "none" }, tool, agent);
    expect(none).toContain("policy.risk_exceeds_max: ");
    // A waiver the policy carries for the issue counts, as it does at run time.
    expect(contractPolicyRefusal({ id: "waived", requireApprovalAtOrAbove: "low", waivers: [{ code: "policy.approval_missing", reason: "load_skill only returns text", approvedBy: "lead" }] }, tool, agent)).toBeUndefined();
  });

  it("--strict (the enterprise policy) loads load_skill and adds no issue: the run's outcome is the same as with no store", async () => {
    const { root, model } = await setup("sw11r-strict-");
    const file = spec(root.project, "named.agent.json", { tools: ["remember"] });
    const before = await omega(root, model, gatewayRun(file, "--strict"));
    await admitOneSkill(root.project);
    const after = await omega(root, model, gatewayRun(file, "--strict"));
    expect(before.error).toContain("Agent contract policy 'enterprise' failed");
    expect(after.code).toBe(before.code);
    expect(after.error).toBe(before.error);
    expect(after.stdout).toBe(before.stdout);
    expect(after.stderr).toContain("omega run: Stored skills: 1 loaded for load_skill (release-notes).");
  }, 120_000);
});

describe("the omega run line says why nothing loaded (LOW-3, LOW-7)", () => {
  it("a run that already has a tool named load_skill keeps its own, and the line says so", async () => {
    const root = trustedChatRoot("sw11r-clash-");
    disposers.push(() => root.dispose());
    await admitOneSkill(root.project);
    const own = { ...createLoadSkillTool([{ name: "mine", kind: "learned skill", description: "d", body: "OWN", source: "s", admission: "a" }]) };
    const tools = new ToolRegistry().register(own);
    const lines: string[] = [];
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo", tools: [LOAD_SKILL_TOOL_NAME] };
    const result = await applyLearnedSkillsToRunSpec(agent, tools, { workspaceRoot: root.project, env: process.env, note: (text) => lines.push(text) });
    expect(result).toBe(agent);
    expect(tools.get(LOAD_SKILL_TOOL_NAME)).toBe(own);
    expect(lines).toEqual(["Stored skills: none loaded (1 admitted). this run already has a tool named load_skill.\n"]);
  });

  it("a store file that does not parse is named as not loaded, in chat and run alike", async () => {
    const root = trustedChatRoot("sw11r-corrupt-");
    disposers.push(() => root.dispose());
    mkdirSync(path.join(root.project, ".omega"), { recursive: true });
    writeFileSync(path.join(root.project, ".omega", "learning-skills.json"), "{ not json");
    const lines: string[] = [];
    const set = await loadLearnedSkillSet({ workspaceRoot: root.project, env: process.env, note: (text) => lines.push(text) });
    expect(set.entries).toEqual([]);
    expect(lines).toEqual(["Stored skills: none loaded; not loaded: .omega/learning-skills.json (the store file could not be read (it does not parse), so none of its records is loaded).\n"]);
    const runLines: string[] = [];
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo" };
    expect(await applyLearnedSkillsToRunSpec(agent, new ToolRegistry(), { workspaceRoot: root.project, env: process.env, note: (text) => runLines.push(text) })).toBe(agent);
    expect(runLines).toEqual(lines);
  });
});
