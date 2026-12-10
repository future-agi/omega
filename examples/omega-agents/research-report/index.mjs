/**
 * Omega Agents example: research to report.
 *
 * A lead agent answers a research question from real files in its workspace and writes a report:
 *
 *   1. A first session ("conventions") stores a house rule in long-term memory, after approval.
 *   2. A second session ("q3-onboarding") plans with todos, recalls that rule, searches sources/,
 *      delegates one file to each of two specialists at the same time, and writes the report.
 *   3. Your approval policy runs on every write: memory notes and files under reports/ only.
 *   4. Your check, not the agent, decides: it re-reads every cited source file and accepts the
 *      report only when each finding is in the file it cites.
 *
 * Keyless by default (a scripted model plays all three agents). With OMEGA_LIVE_VERTEX=1 it runs on
 * Gemini through Vertex AI (or OMEGA_LIVE_MODEL=<vendor>:<model>), capped at 40 model calls for both sessions; a real
 * model decides for itself, so its report may fail the check.
 *
 *     node examples/omega-agents/research-report/index.mjs [workspace-dir]
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOmegaAgent, createOmegaAgentMemoryGate } from "../../../packages/agent-harness/dist/agents/index.js";
import { isMain } from "../../cookbook/_shared/fixtures.mjs";
import { changedFiles, collect, exampleModel, modelLabel, prepareWorkspace, snapshotFiles } from "../_shared/support.mjs";
import { REPORT_PATH, researchReply, SPECIALISTS } from "./model.mjs";

const FIXTURE = fileURLToPath(new URL("./workspace", import.meta.url));
export const QUESTION = "What slows new customers down in Q3, and what should we fix first? Recall the report conventions first. " +
  `Write each finding on its own line starting with "- ", to ${REPORT_PATH}.`;
export const CONVENTION_TASK = "Remember, with memory_remember, this convention for every later report: " +
  "end every finding with the file it came from, as (source: <path>).";

// 1. Your approval policy. It sees one exact call at a time and answers true or false; it can never
//    widen into a standing grant. Here: memory notes, and files under reports/, nothing else.
export function reportPolicy(log = []) {
  return (request, { sessionId, agent }) => {
    const path = String(request.arguments.path ?? "");
    const approved = request.toolName === "memory_remember" || (request.toolName === "file_write" && path.startsWith("reports/"));
    log.push({ sessionId, agent: agent ?? "lead", tool: request.toolName, path, approved });
    return approved;
  };
}

// 2. The agent. Memory, delegation and the approval policy are opt-in; the workspace tools, todos,
//    limits and protected paths are built in. Both sessions share one memory scope through the gate:
//    the conventions session may write it, the research session may only read it.
export async function createResearchAgent({ workspaceRoot, model = exampleModel(researchReply, { id: "scripted-research", maxLiveCalls: 40 }), log = [] }) {
  const gate = createOmegaAgentMemoryGate([
    { sessionId: "conventions", scope: "reports", rights: ["write"] },
    { sessionId: "q3-onboarding", scope: "reports", rights: ["read"] }
  ]);
  return createOmegaAgent({
    provider: model,
    workspaceRoot,
    instructions: "You answer research questions from the files in this workspace. Write reports under reports/ only.",
    approval: reportPolicy(log),
    memory: { scope: "reports", gate },
    delegation: { subagents: SPECIALISTS },
    maxModelCalls: 24,
    maxToolCalls: 40
  });
}

// 3. Your check. Quotes use exact source substrings; unquoted numbers use source values.
//    In numeric findings citing this example's category,tickets CSV, one literal category label
//    restricts counts to its row; an adjacent "<row count> of <N>" checks N against the total.
//    Numeric CSV findings with multiple literal category labels are refused; with none,
//    only count/total membership is checked. This is not a verifier of arbitrary prose.
const NUMBER = /(?<![\w.])\d[\d,]*(?:\.\d+)?(?![\w])/g;
const numbersIn = (text) => [...text.matchAll(NUMBER)].map((match) => match[0].replaceAll(",", ""));

// Only the fixture's two-column, unquoted schema is supported. Refuse other shapes rather
// than mixing unrelated numeric columns, duplicate labels or malformed values into a total.
function ticketCounts(text) {
  const [header, ...records] = text.trim().split(/\r?\n/).map((line) => line.split(",").map((cell) => cell.trim()));
  if (header.length !== 2 || header[0] !== "category" || header[1] !== "tickets" || records.length === 0) return null;
  const seen = new Set();
  const rows = [];
  for (const fields of records) {
    const [category, count] = fields;
    if (fields.length !== 2 || !/^[a-z][a-z _-]*$/i.test(category) || !/^(?:0|[1-9]\d*)$/.test(count) ||
        !Number.isSafeInteger(Number(count)) || seen.has(category.toLowerCase())) return null;
    seen.add(category.toLowerCase());
    rows.push({ category, count });
  }
  const total = rows.reduce((sum, row) => sum + Number(row.count), 0);
  return Number.isSafeInteger(total) ? { rows, total: String(total) } : null;
}

export function checkReport(workspaceRoot) {
  const reportFile = join(workspaceRoot, REPORT_PATH);
  if (!existsSync(reportFile)) return { ok: false, findings: 0, problems: [`no report at ${REPORT_PATH}`], report: "" };
  const report = readFileSync(reportFile, "utf8");
  const findings = report.split("\n").filter((line) => line.startsWith("- "));
  const problems = [];
  for (const finding of findings) {
    const cited = /^(.*)\(source: ([^)]+)\)\.?$/.exec(finding);
    if (!cited) {
      problems.push(`no source: ${finding}`);
      continue;
    }
    const [, claim, source] = cited;
    // Only the source files count as evidence; the check never reads a path the agent made up.
    if (!/^sources\/[\w.-]+$/.test(source) || !existsSync(join(workspaceRoot, source))) {
      problems.push(`not a source file: ${source}`);
      continue;
    }
    const text = readFileSync(join(workspaceRoot, source), "utf8");
    const quotes = [...claim.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const unquoted = claim.replace(/"[^"]*"/g, "");
    const numbers = [...unquoted.matchAll(NUMBER)];
    if (quotes.length === 0 && numbers.length === 0) problems.push(`nothing to check: ${finding}`);
    for (const quote of quotes) if (!text.includes(quote)) problems.push(`quote not in ${source}: "${quote}"`);
    let known = new Set(numbersIn(text));
    let csv;
    let named = [];
    if (source.endsWith(".csv") && numbers.length > 0) {
      csv = ticketCounts(text);
      if (!csv) {
        problems.push(`unsupported CSV in ${source}: expected unique category,tickets rows with non-negative integer counts`);
        continue;
      }
      known = new Set([...csv.rows.map((row) => row.count), csv.total]);
      // Include quoted category labels, but require a whole label (not a substring of a word).
      named = csv.rows.filter((row) => new RegExp(`(?<![\\w])${row.category}(?![\\w])`, "i").test(claim));
      if (named.length > 1) problems.push(`use one CSV category per finding in ${source}: ${finding}`);
    }
    for (const [index, match] of numbers.entries()) {
      const number = match[0].replaceAll(",", "");
      if (!known.has(number)) problems.push(`number not in ${source}: ${number}`);
      else if (named.length === 1) {
        const previous = numbers[index - 1];
        const partOfTotal = previous && previous[0].replaceAll(",", "") === named[0].count &&
          /^\s+of\s+$/i.test(unquoted.slice(previous.index + previous[0].length, match.index));
        if (partOfTotal) {
          if (number !== csv.total) problems.push(`total not in ${source}: ${number} (expected ${csv.total})`);
        } else if (number !== named[0].count) {
          problems.push(`number not in ${source} row ${named[0].category}: ${number} (expected ${named[0].count})`);
        }
      }
    }
  }
  if (findings.length === 0) problems.push("the report has no findings");
  return { ok: problems.length === 0, findings: findings.length, problems, report };
}

/** Run the whole example in `workspaceRoot` (a fresh copy of ./workspace when omitted). */
export async function runResearchExample({ workspaceRoot = prepareWorkspace(FIXTURE, undefined, "omega-agents-research-"), model } = {}) {
  const log = [];
  const before = snapshotFiles(workspaceRoot);
  const agent = await createResearchAgent({ workspaceRoot, log, ...(model ? { model } : {}) });
  try {
    const conventions = await collect(agent, { sessionId: "conventions", task: CONVENTION_TASK });
    const research = await collect(agent, { sessionId: "q3-onboarding", task: QUESTION });
    const changed = changedFiles(before, snapshotFiles(workspaceRoot));
    const check = research.result.status === "completed" ? checkReport(workspaceRoot) : { ok: false, findings: 0, problems: [`run ${research.result.status}`], report: "" };
    return { workspaceRoot, agent, log, conventions, research, changed, check };
  } finally {
    await agent.close();
  }
}

/** The lines `node index.mjs` prints. */
export function summary({ workspaceRoot, agent, log, conventions, research, changed, check }) {
  const { result, events } = research;
  const memory = [...conventions.events, ...events].filter((event) => event.type === "memory");
  return [
    `model: ${modelLabel()}`,
    `workspace: ${workspaceRoot}`,
    `capabilities: ${agent.capabilities.filter((item) => item.status !== "unavailable").map((item) => item.name).join(", ")}`,
    ...memory.map((event) => `memory ${event.action} by ${event.sessionId}: ${event.allowed ? event.ids.length + " note(s)" : "refused"}`),
    ...log.map((entry) => `approval ${entry.tool} ${entry.path || ""} (${entry.sessionId}, ${entry.agent}): ${entry.approved ? "approved" : "denied"}`.replace("  (", " (")),
    // Delegations are listed in the order they finished; sorted here so the printout is stable.
    ...(result.delegations ?? []).map((record) => `delegation ${record.agent}: ${record.status}, ${record.output}`).sort(),
    ...result.todos.items.map((todo) => `todo ${todo.status}: ${todo.title}`),
    `run: ${result.status}, ${result.modelCalls} model calls, ${result.toolCalls} tool calls`,
    `files changed: ${changed.join(", ") || "none"}`,
    `check: ${check.ok ? `accepted, ${check.findings} findings match their sources` : `REJECTED, ${check.problems.join("; ")}`}`,
    "",
    check.report.trimEnd()
  ];
}

if (isMain(import.meta.url)) {
  const outcome = await runResearchExample({ ...(process.argv[2] ? { workspaceRoot: prepareWorkspace(FIXTURE, process.argv[2]) } : {}) });
  for (const line of summary(outcome)) console.log(line);
  process.exitCode = outcome.check.ok ? 0 : 1;
}
