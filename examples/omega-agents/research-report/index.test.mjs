// Keyless tests for the research-to-report example.
// Run: node --test examples/omega-agents/research-report/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent, createOmegaAgentMemoryGate } from "../../../packages/agent-harness/dist/agents/index.js";
import { prepareWorkspace } from "../_shared/support.mjs";
import { checkReport, CONVENTION_TASK, QUESTION, reportPolicy, runResearchExample } from "./index.mjs";
import { CONVENTION, REPORT_PATH, researchReply, SPECIALISTS } from "./model.mjs";

// Keyless by construction, even if the shell exported a live model.
delete process.env.OMEGA_LIVE_VERTEX;
delete process.env.OMEGA_LIVE_MODEL;

const HERE = fileURLToPath(new URL(".", import.meta.url));
const FIXTURE = join(HERE, "workspace");
const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scratch = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-agents-research-test-")));
  dirs.push(dir);
  return dir;
};
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// The report, written out by hand from the three source files: what a correct run must produce.
const EXPECTED = [
  "# What slows new customers down (Q3)",
  "",
  '- Interviews: "Onboarding took us nine days because the SSO setup guide skipped the SCIM step." (source: sources/interviews.md)',
  "- Support: onboarding is the largest ticket category, 63 of 149 tickets. (source: sources/support-tickets.csv)",
  '- Survey: "Customers still in onboarding, their first 90 days, gave an NPS of 22." (source: sources/survey.md)',
  "",
  "Fix first: onboarding.",
  ""
].join("\n");

for (const relative of [false, true]) test(`node index.mjs, with a ${relative ? "relative" : "absolute"} workspace, writes the report the sources support and nothing else`, () => {
  const cwd = scratch();
  const workspace = join(cwd, "ws");
  const env = { ...process.env };
  for (const name of ["OMEGA_LIVE_VERTEX", "OMEGA_LIVE_MODEL", "NODE_TEST_CONTEXT"]) delete env[name];
  const child = spawnSync(process.execPath, [join(HERE, "index.mjs"), relative ? "./ws" : workspace], { cwd, env, encoding: "utf8", timeout: 120_000 });
  assert.equal(child.status, 0, child.stderr);
  const root = realpathSync(workspace);
  // The artifact, read from disk, equals the hand-written report; the sources are byte-identical.
  assert.equal(readFileSync(join(root, REPORT_PATH), "utf8"), EXPECTED);
  for (const name of readdirSync(join(FIXTURE, "sources"))) assert.equal(sha(join(root, "sources", name)), sha(join(FIXTURE, "sources", name)));
  assert.deepEqual(readdirSync(root).sort(), [".omega", "reports", "sources"]);
  assert.match(child.stdout, /^check: accepted, 3 findings match their sources$/m);
  assert.match(child.stdout, /^run: completed, 12 model calls, 15 tool calls$/m);
  // Both sessions persisted, and the memory scope holds the convention, written by the first session.
  assert.equal(readdirSync(join(root, ".omega/agents/sessions")).length, 2);
  const memory = readdirSync(join(root, ".omega/agents/memory"));
  assert.equal(memory.length, 1);
  const stored = readdirSync(join(root, ".omega/agents/memory", memory[0])).map((name) => readFileSync(join(root, ".omega/agents/memory", memory[0], name), "utf8")).join("\n");
  assert.ok(stored.includes(CONVENTION));
});

test("plan, memory, delegation and approvals: what each agent was shown and allowed", async () => {
  const model = functionModel({ id: "scripted-research", respond: researchReply });
  const outcome = await runResearchExample({ workspaceRoot: prepareWorkspace(FIXTURE, join(scratch(), "ws")), model });
  const { result, events } = outcome.research;
  assert.equal(result.status, "completed");
  assert.equal(outcome.check.ok, true);

  // Plan: three todos, all completed by the lead agent.
  assert.deepEqual(result.todos.items.map((todo) => [todo.status, todo.title]), [
    ["completed", "Recall the report conventions"], ["completed", "Gather evidence from sources/"], ["completed", "Write reports/q3-onboarding.md"]]);
  // Memory: the conventions session wrote one note; the research session recalled that note, with its writer.
  const memory = [...outcome.conventions.events, ...events].filter((event) => event.type === "memory");
  assert.deepEqual(memory.map((event) => [event.action, event.sessionId, event.allowed]), [["write", "conventions", true], ["recall", "q3-onboarding", true]]);
  assert.deepEqual(memory[1].ids, memory[0].ids);
  // Delegation: one specialist per file the search found; each read only its own file.
  assert.deepEqual(result.delegations.map((record) => [record.agent, record.status, record.toolsUsed.join()]).sort(), [
    ["data-analyst", "completed", "file_read"], ["quote-finder", "completed", "file_read"], ["quote-finder", "completed", "file_read"]]);
  const specialistRequests = model.requests.filter((request) => request.agent.id !== "omega-agents-application");
  assert.equal(specialistRequests.length, 6);
  for (const request of specialistRequests) {
    // A separate context: its own instructions, no lead history, todos or memory, and only read tools.
    assert.deepEqual(request.tools.map((tool) => tool.name).sort(), ["file_list", "file_read", "workspace_search"]);
    assert.ok(!JSON.stringify(request.messages).includes(QUESTION));
    assert.ok(!JSON.stringify(request.messages).includes(CONVENTION));
  }
  // The lead was offered the memory and delegation tools; each specialist's model saw its own file only.
  const leadTools = model.requests.find((request) => request.agent.id === "omega-agents-application").tools.map((tool) => tool.name);
  for (const name of ["memory_recall", "memory_remember", "omega_delegate", "omega_todo", "file_write"]) assert.ok(leadTools.includes(name), name);
  // Approvals: the policy saw exactly the two writes, and approved both.
  assert.deepEqual(outcome.log.map((entry) => [entry.sessionId, entry.tool, entry.path, entry.approved]), [
    ["conventions", "memory_remember", "", true], ["q3-onboarding", "file_write", REPORT_PATH, true]]);
});

test("without a read grant the convention is not recalled, the report cites nothing, and the check rejects it", async () => {
  const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
  const model = functionModel({ id: "scripted-research", respond: researchReply });
  const gate = createOmegaAgentMemoryGate([{ sessionId: "conventions", scope: "reports", rights: ["write"] }]);
  const agent = await createOmegaAgent({ provider: model, workspaceRoot: root, approval: reportPolicy(), memory: { scope: "reports", gate },
    instructions: "You answer research questions from the files in this workspace. Write reports under reports/ only.",
    delegation: { subagents: SPECIALISTS }, maxModelCalls: 24 });
  await agent.run({ sessionId: "conventions", task: CONVENTION_TASK });
  const result = await agent.run({ sessionId: "q3-onboarding", task: QUESTION });
  await agent.close();
  assert.equal(result.status, "completed");
  const recall = model.requests.at(-1).messages.find((message) => message.role === "tool" && message.toolCallId === "recall");
  assert.match(String(recall.content), /session q3-onboarding holds no read grant on memory scope reports/);
  const check = checkReport(root);
  assert.equal(check.ok, false);
  assert.equal(check.problems.length, 3);
  assert.ok(check.problems.every((problem) => problem.startsWith("no source:")));
});

test("a write the policy refuses never reaches the disk", async () => {
  const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
  const model = functionModel({ id: "scripted-research", respond: researchReply });
  const asked = [];
  const agent = await createOmegaAgent({ provider: model, workspaceRoot: root, instructions: "Answer from the files.",
    approval: (request) => { asked.push(request.toolName); return false; },
    memory: { scope: "reports", gate: createOmegaAgentMemoryGate([{ sessionId: "q3-onboarding", scope: "reports", rights: ["read", "write"] }]) },
    delegation: { subagents: SPECIALISTS }, maxModelCalls: 24 });
  const result = await agent.run({ sessionId: "q3-onboarding", task: QUESTION });
  await agent.close();
  assert.deepEqual(asked, ["file_write"]);
  assert.equal(existsSync(join(root, "reports")), false);
  // The tool body never ran; the model was shown the denial in place of a result.
  assert.equal(result.toolsUsed.includes("file_write"), false);
  const shown = model.requests.at(-1).messages.find((message) => message.role === "tool" && message.toolCallId === "write");
  assert.deepEqual(JSON.parse(String(shown.content)).approval, "rejected");
});

test("the check is not a rubber stamp: a wrong total, an invented quote or number, or an unverifiable line is rejected", () => {
  const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
  mkdirSync(join(root, "reports"));
  const problems = (text) => {
    writeFileSync(join(root, REPORT_PATH), text);
    return checkReport(root).problems;
  };
  assert.deepEqual(problems(EXPECTED), []);
  assert.deepEqual(problems(EXPECTED.replace("63 of 149", "63 of 150")), ["number not in sources/support-tickets.csv: 150"]);
  assert.deepEqual(problems(EXPECTED.replace("nine days", "two days")), [
    'quote not in sources/interviews.md: "Onboarding took us two days because the SSO setup guide skipped the SCIM step."']);
  assert.deepEqual(problems(EXPECTED.replace("- Survey: ", "- Survey, 312 answers, NPS 23: ")), ["number not in sources/survey.md: 23"]);
  assert.deepEqual(problems(`${EXPECTED}- Onboarding is slow. (source: sources/survey.md)\n`), ["nothing to check: - Onboarding is slow. (source: sources/survey.md)"]);
  assert.deepEqual(problems("# Empty\n"), ["the report has no findings"]);
  assert.deepEqual(problems("- 63 tickets. (source: ../../etc/hosts)\n- 63 tickets. (source: sources/none.csv)\n"), [
    "not a source file: ../../etc/hosts", "not a source file: sources/none.csv"]);
  rmSync(join(root, REPORT_PATH));
  assert.deepEqual(checkReport(root).problems, [`no report at ${REPORT_PATH}`]);
});

// OWNER-11: a number occurring in a different CSV row is not evidence for this category.
const TICKET_COUNTS = [["onboarding", 63], ["billing", 41], ["integrations", 27], ["performance", 18]];
for (const [category, expected] of TICKET_COUNTS) {
  for (const [, count] of TICKET_COUNTS) test(`CSV category ${category}: ${count} tickets is ${count === expected ? "accepted" : "rejected"}`, () => {
    const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
    mkdirSync(join(root, "reports"));
    // Case differences and a quoted row label must not bypass row matching.
    for (const label of [category, category.toUpperCase(), `"${category}"`]) {
      writeFileSync(join(root, REPORT_PATH), `- ${label} generated ${count} tickets. (source: sources/support-tickets.csv)\n`);
      const check = checkReport(root);
      assert.equal(check.ok, count === expected, `${label}: ${count}, ${JSON.stringify(check.problems)}`);
      assert.equal(check.findings, 1);
    }
  });
  test(`CSV category ${category}: row counts and totals have separate roles`, () => {
    const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
    mkdirSync(join(root, "reports"));
    const accepted = (claim) => {
      writeFileSync(join(root, REPORT_PATH), `- ${claim} (source: sources/support-tickets.csv)\n`);
      return checkReport(root).ok;
    };
    assert.equal(accepted(`${category} generated ${expected} of 149 tickets.`), true);
    assert.equal(accepted(`${category} generated 149 tickets.`), false, "the total is not a category count");
    assert.equal(accepted(`${category} generated ${expected} of ${expected} tickets.`), false, "a category count is not the total");
    for (const [other, count] of TICKET_COUNTS) {
      if (other === category) continue;
      assert.equal(accepted(`${category} generated ${count} of 149 tickets.`), false, "a valid total must not mask a swapped count");
      assert.equal(accepted(`${category} generated ${expected} of ${count} tickets.`), false, "another category's count is not the total");
    }
  });
}

test("CSV numeric findings with multiple categories are refused rather than pooled", () => {
  const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
  mkdirSync(join(root, "reports"));
  for (const claim of ["Billing generated 63 tickets and onboarding generated 41 tickets.", "Billing and onboarding generated 41 and 63 tickets, respectively."]) {
    writeFileSync(join(root, REPORT_PATH), `- ${claim} (source: sources/support-tickets.csv)\n`);
    const check = checkReport(root);
    assert.equal(check.ok, false);
    assert.ok(check.problems.some((problem) => problem.includes("one CSV category per finding")), check.problems.join("; "));
  }
});

test("CSV quoted evidence still uses exact substring matching", () => {
  const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
  mkdirSync(join(root, "reports"));
  for (const [quote, expected] of [["billing,41", true], ["billing,63", false]]) {
    writeFileSync(join(root, REPORT_PATH), `- "${quote}" (source: sources/support-tickets.csv)\n`);
    assert.equal(checkReport(root).ok, expected);
  }
});

test("CSV row values and their total are read from the cited file, not hardcoded", () => {
  const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
  mkdirSync(join(root, "reports"));
  writeFileSync(join(root, "sources/support-tickets.csv"), "category,tickets\r\nonboarding,64\r\nbilling,41\r\nintegrations,27\r\nperformance,18\r\n");
  for (const [claim, expected] of [["Onboarding generated 64 of 150 tickets.", true], ["Billing generated 64 tickets.", false], ["Onboarding generated 63 of 149 tickets.", false]]) {
    writeFileSync(join(root, REPORT_PATH), `- ${claim} (source: sources/support-tickets.csv)\n`);
    assert.equal(checkReport(root).ok, expected, claim);
  }
});

test("CSV numeric checks refuse unsupported or ambiguous source schemas", () => {
  const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
  mkdirSync(join(root, "reports"));
  writeFileSync(join(root, REPORT_PATH), "- Billing generated 41 tickets. (source: sources/support-tickets.csv)\n");
  for (const csv of [
    "category,tickets,days\nbilling,41,63\n",
    "category,tickets\nbilling,41\nBILLING,63\n",
    "category,tickets\nbilling,41\nonboarding,not-a-count\n",
    "category,tickets\nbilling,41\nonboarding,-63\n"
  ]) {
    writeFileSync(join(root, "sources/support-tickets.csv"), csv);
    const check = checkReport(root);
    assert.equal(check.ok, false, csv);
    assert.ok(check.problems.some((problem) => problem.includes("unsupported CSV")), check.problems.join("; "));
  }
});

// OWNER11-CORRECTNESS-01: "total of" is a category claim, not a part-of-total denominator.
for (const [category, count] of TICKET_COUNTS) {
  const label = category[0].toUpperCase() + category.slice(1);
  for (const [value, expected] of [[count, true], [149, false]]) {
    test(`CSV category ${category}: a total of ${value} tickets is ${expected ? "accepted" : "rejected"}`, () => {
      const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
      mkdirSync(join(root, "reports"));
      writeFileSync(join(root, REPORT_PATH), `- ${label} generated a total of ${value} tickets. (source: sources/support-tickets.csv)\n`);
      const check = checkReport(root);
      assert.equal(check.ok, expected, JSON.stringify(check.problems));
      assert.equal(check.findings, 1);
    });
  }
}

for (const claim of [
  "Billing generated tickets of 149.",
  "Billing generated 41 tickets, a total of 149 tickets.",
  "Billing generated 41; of 149 tickets.",
  "Billing generated 41 of 149 of 149 tickets."
]) test(`CSV total requires an adjacent category count: ${claim}`, () => {
  const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
  mkdirSync(join(root, "reports"));
  writeFileSync(join(root, REPORT_PATH), `- ${claim} (source: sources/support-tickets.csv)\n`);
  const check = checkReport(root);
  assert.equal(check.ok, false, JSON.stringify(check.problems));
  assert.equal(check.findings, 1);
});
