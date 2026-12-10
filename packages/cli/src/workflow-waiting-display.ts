import type { WorkflowRunRecord } from "@omega/core";
import { workflowApprovalDisplayText, workflowResumeCommand } from "./workflow-approval-display.js";
import { DEFAULT_WORKFLOW_RUN_STORE_PATH } from "./workflow-run-store-path.js";
import { workflowWaitStates } from "./workflow-resume-claim.js";

const MAX_QUESTION_CHARACTERS = 600;

/** How to answer a run the CLI cannot resume: from the program that defines its tools. */
export const ANSWER_FROM_CODE = "Answer it from your code: AgentWorkflowRunner.resume (see Pause inside a tool step)";

/** A tool step's interrupt payload as text: a string as it is, an object's own `question` or else `ask`, anything else as indented JSON. */
function interruptQuestion(payload: unknown): string | undefined {
  if (payload === null || payload === undefined) return undefined;
  let text: string | undefined;
  if (typeof payload === "string") text = payload;
  else {
    if (typeof payload === "object" && !Array.isArray(payload)) {
      for (const field of ["question", "ask"]) {
        const value = Object.prototype.hasOwnProperty.call(payload, field) ? (payload as Record<string, unknown>)[field] : undefined;
        if (typeof value === "string" && value.trim() !== "") { text = value; break; }
      }
    }
    text ??= JSON.stringify(payload, null, 2);
  }
  if (text === undefined || text === "") return undefined;
  const characters = Array.from(text);
  return characters.length <= MAX_QUESTION_CHARACTERS ? text : `${characters.slice(0, MAX_QUESTION_CHARACTERS - 1).join("")}…`;
}

/**
 * The lines that say what a waiting run waits for: "Waiting for an answer to <key>: <question>" for a tool-step interrupt,
 * "Waiting for an answer to <key>" for an ordinary wait step. Continuation lines of a multi-line question are
 * indented under the first. Each is followed by the command that answers it: "Answer it: omega workflow resume <run>
 * --resume-key <key> --value <answer>", with the store it was read from when that is not the default, its arguments
 * quoted as the shell needs (workflow-approval-display.ts `workflowResumeCommand`). A run the CLI cannot resume (`cliCanResume`
 * false: a tool step uses a tool defined in your own code, which `omega workflow resume` refuses) gets
 * "Answer it from your code: AgentWorkflowRunner.resume (see Pause inside a tool step)" instead. Every line goes through the
 * display sanitizer.
 */
export function workflowWaitingLines(record: WorkflowRunRecord, indent: string, runStorePath?: string, cliCanResume = true): string[] {
  const store = runStorePath === undefined || runStorePath === DEFAULT_WORKFLOW_RUN_STORE_PATH ? undefined : runStorePath;
  const seen = new Set<string>();
  return workflowWaitStates(record).flatMap((state) => {
    if (typeof state.resumeKey !== "string" || seen.has(state.resumeKey)) return [];
    seen.add(state.resumeKey);
    // An ordinary wait's reason already reads "Waiting for ...", and get prints it in the output: the key alone says what to answer.
    const detail = /:interrupt:\d+$/.test(state.resumeKey) ? interruptQuestion(state.input) : undefined;
    const head = `${indent}Waiting for an answer to ${workflowApprovalDisplayText(state.resumeKey)}`;
    const answer = cliCanResume ? `${indent}Answer it: ${workflowResumeCommand(String(record.id), state.resumeKey, store)}` : `${indent}${ANSWER_FROM_CODE}`;
    if (detail === undefined) return [head, answer];
    const [first = "", ...rest] = detail.split("\n").map((line) => workflowApprovalDisplayText(line.replace(/\r$/, "")));
    return [`${head}: ${first}`, ...rest.map((line) => `${indent}  ${line}`), answer];
  });
}
