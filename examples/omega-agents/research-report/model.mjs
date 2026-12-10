/**
 * The research example's scripted model. It plays the lead agent and both specialists with no key:
 * every reply is a function of what the request shows (the task, and which tool results have come
 * back), never of a call counter, so the specialists can run at the same time. Each specialist's
 * answer is computed from the file content its own `file_read` returned, so a wrong file or a
 * refused read shows up in the report and fails the check.
 */
import { call, firstUserText, hasResult, resultJson } from "../_shared/support.mjs";

/** What the conventions session asks the agent to remember. */
export const CONVENTION = "Report convention: end every finding with the file it came from, as (source: <path>).";

/** The plan the lead agent writes before it starts. */
export const PLAN = ["Recall the report conventions", "Gather evidence from sources/", "Write reports/q3-onboarding.md"];

export const REPORT_PATH = "reports/q3-onboarding.md";

/** Two declared specialists. Each gets the default read-only tools: file_list, file_read and workspace_search. */
export const SPECIALISTS = [
  {
    name: "data-analyst",
    description: "Totals a CSV of counts per category",
    instructions: "Read the CSV file named in your task. Answer on one line: TOP=<category> COUNT=<n> TOTAL=<n> FILE=<path>."
  },
  {
    name: "quote-finder",
    description: "Quotes the first line of a notes file about a topic",
    instructions: "Read the file named in your task. Answer on one line: QUOTE=<the sentence, verbatim> FILE=<path>."
  }
];

/** Answers every model call of the example: the lead agent and both specialists. */
export function researchReply(request) {
  if (request.agent.id === "data-analyst") return dataAnalyst(request);
  if (request.agent.id === "quote-finder") return quoteFinder(request);
  return lead(request);
}

function lead(request) {
  if (firstUserText(request).startsWith("Remember")) {
    return hasResult(request, "remember")
      ? "Noted. Later sessions with a read grant can recall it."
      : { toolCalls: [call("remember", "memory_remember", { content: CONVENTION })] };
  }
  // 1. Plan.
  if (!hasResult(request, "plan-1")) {
    return { toolCalls: PLAN.map((title, index) => call(`plan-${index + 1}`, "omega_todo", { action: "add", title })) };
  }
  // 2. Recall the conventions and find the files that mention the topic.
  if (!hasResult(request, "recall")) {
    return {
      toolCalls: [
        call("recall", "memory_recall", { query: "report convention source" }),
        call("search", "workspace_search", { query: "onboarding", path: "sources" })
      ]
    };
  }
  // 3. One specialist per file the search found, all at once.
  const files = [...new Set((resultJson(request, "search")?.results ?? []).map((hit) => hit.path))].sort();
  if (!hasResult(request, "delegate-1")) {
    return {
      toolCalls: files.map((file, index) =>
        call(`delegate-${index + 1}`, "omega_delegate", file.endsWith(".csv")
          ? { agent: "data-analyst", task: `Total the tickets column of ${file}.` }
          : { agent: "quote-finder", task: `In ${file}, quote the first sentence about onboarding.` })
      )
    };
  }
  // 4. Write the report from the specialists' answers, in the remembered format.
  if (!hasResult(request, "write")) {
    const cite = (resultJson(request, "recall")?.results ?? []).some((note) => note.content.includes("(source: <path>)"));
    const answers = files.map((_, index) => String(resultJson(request, `delegate-${index + 1}`)?.output ?? ""));
    return { toolCalls: [call("write", "file_write", { path: REPORT_PATH, content: report(answers, cite) })] };
  }
  // 5. Close the plan, then answer.
  const todos = (resultJson(request, "plan-3")?.items ?? []).filter((item) => item.status !== "completed");
  if (!hasResult(request, "done-1") && todos.length > 0) {
    return { toolCalls: todos.map((todo, index) => call(`done-${index + 1}`, "omega_todo", { action: "complete", id: todo.id })) };
  }
  return `Wrote ${REPORT_PATH} from ${files.length} sources.`;
}

/** The report text: one finding per specialist answer. */
export function report(answers, cite) {
  const findings = answers.map((answer) => {
    const file = /FILE=(\S+)/.exec(answer)?.[1] ?? "unknown";
    const label = file.endsWith(".csv") ? "Support" : /interview/.test(file) ? "Interviews" : "Survey";
    const totals = /TOP=(\S+) COUNT=(\d+) TOTAL=(\d+)/.exec(answer);
    const text = totals
      ? `${totals[1]} is the largest ticket category, ${totals[2]} of ${totals[3]} tickets.`
      : `"${/QUOTE=(.*) FILE=/.exec(answer)?.[1] ?? ""}"`;
    return `- ${label}: ${text}${cite ? ` (source: ${file})` : ""}`;
  });
  const top = answers.map((answer) => /TOP=(\S+)/.exec(answer)?.[1]).find(Boolean) ?? "unknown";
  return ["# What slows new customers down (Q3)", "", ...findings, "", `Fix first: ${top}.`, ""].join("\n");
}

const taskFile = (request, pattern) => pattern.exec(firstUserText(request))?.[0];

function dataAnalyst(request) {
  const file = taskFile(request, /sources\/[\w.-]+\.csv/);
  if (!hasResult(request, "read")) return { toolCalls: [call("read", "file_read", { path: file })] };
  const rows = String(resultJson(request, "read")?.content ?? "").trim().split("\n").slice(1).map((line) => line.split(","));
  const counts = rows.map(([category, count]) => ({ category, count: Number(count) }));
  const top = counts.reduce((best, row) => (row.count > best.count ? row : best), { category: "none", count: -1 });
  const total = counts.reduce((sum, row) => sum + row.count, 0);
  return `TOP=${top.category} COUNT=${top.count} TOTAL=${total} FILE=${file}`;
}

function quoteFinder(request) {
  const file = taskFile(request, /sources\/[\w.-]+\.md/);
  if (!hasResult(request, "read")) return { toolCalls: [call("read", "file_read", { path: file })] };
  const lines = String(resultJson(request, "read")?.content ?? "").split("\n");
  const line = lines.find((text) => /onboarding/i.test(text) && !text.startsWith("#")) ?? "";
  // A quoted remark keeps only the words inside its quotes; a plain line is quoted whole.
  const sentence = /"([^"]+)"/.exec(line)?.[1] ?? line.replace(/^>\s*/, "").trim();
  return `QUOTE=${sentence} FILE=${file}`;
}
