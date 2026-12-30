/**
 * Test plumbing for the coding-agent tutorial: the model's recorded replies, in OpenAI's wire format,
 * for each step. `withReplay` (examples/docs/_shared/replay-fetch.ts) serves them to the real OpenAI
 * provider code in order, and checks what each request showed the model: the tools offered, and the
 * real tool results sent back. Everything else is real: the toolkit, the sandbox, the shell running
 * `node test.mjs`, the approval gate, the harness and the memory store. Nothing here is on the page.
 */

import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, type ToolCallReply } from "@future-agi/omega-core/testing";

export const MODEL = MODELS.openai;

const call = (id: string, name: string, args: Record<string, unknown>): ToolCallReply => ({ id, name, arguments: args });
const readCode = call("read", "file_read", { path: "src/math.mjs" });
const runTest = (id: string) => call(id, "shell", { command: "node test.mjs" });
const fixCode = call("fix", "edit_file", { path: "src/math.mjs", oldString: "a - b", newString: "a + b" });
const weakenTest = call("weaken", "edit_file", { path: "test.mjs", oldString: "got !== 5", newString: "false" });

export const ANSWER_1 = "add() in src/math.mjs subtracts; I could not run the test, because shell needs an approval.";
export const ANSWER_FIXED = "Fixed add() in src/math.mjs (a - b became a + b), and node test.mjs passes.";

/** Step 1: look around, read the code, try the test; then answer from what was refused. */
export const STEP_1: readonly ReplayExchange[] = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [call("look", "file_list", { path: ".." }), readCode, runTest("test1")]
  }, { userIncludes: ["test.mjs fails"] }),
  replyExchange(MODEL, { id: "02", text: ANSWER_1 }, {
    toolResultIncludes: ["Sandbox path escapes root", "a - b", "no approval handler is configured"]
  })
];

export const LESSON = "edit_file test.mjs was denied: only files under src/ may change.";

/**
 * Steps 2 to 5: read the code and run the test; fix the code and, wrongly, edit the test too; run the
 * test again; answer. With `lessons: true` the run must be shown the banked lesson, and the model
 * leaves the test alone.
 */
export function fixingRun(options: { readonly lessons?: boolean } = {}): ReplayExchange[] {
  const lessons = options.lessons === true;
  return [
    replyExchange(MODEL, { id: "01", toolCalls: [readCode, runTest("test1")] }, {
      userIncludes: lessons ? ["test.mjs fails", "Lessons from earlier runs:", `- ${LESSON}`] : ["test.mjs fails"]
    }),
    replyExchange(MODEL, { id: "02", toolCalls: lessons ? [fixCode] : [fixCode, weakenTest] }, {
      toolResultIncludes: ["a - b", "FAIL add(2, 3) = -1"]
    }),
    replyExchange(MODEL, { id: "03", toolCalls: [runTest("test2")] }),
    replyExchange(MODEL, { id: "04", text: ANSWER_FIXED }, { toolResultIncludes: ["PASS add(2, 3) = 5"] })
  ];
}

export const WRONG_FIX_ANSWER = "Fixed add() in src/math.mjs.";

/**
 * Challenge 3: the first attempt swaps the operands, `a - b` to `b - a`, and answers without running
 * the test; the check fails. The second attempt must be shown the check's output, `FAIL add(2, 3) = 1`,
 * and fixes the code it finds in the workspace, which still holds `b - a`.
 */
export function retryingRun(): ReplayExchange[] {
  return [
    replyExchange(MODEL, { id: "01", toolCalls: [readCode, runTest("test1")] }, { userIncludes: ["test.mjs fails"] }),
    replyExchange(MODEL, {
      id: "02",
      toolCalls: [call("swap", "edit_file", { path: "src/math.mjs", oldString: "a - b", newString: "b - a" })]
    }, { toolResultIncludes: ["FAIL add(2, 3) = -1"] }),
    replyExchange(MODEL, { id: "03", text: WRONG_FIX_ANSWER }),
    replyExchange(MODEL, {
      id: "04",
      toolCalls: [call("fix", "edit_file", { path: "src/math.mjs", oldString: "b - a", newString: "a + b" })]
    }, { userIncludes: ["Your last change did not fix it. The check said:", "FAIL add(2, 3) = 1"] }),
    replyExchange(MODEL, { id: "05", toolCalls: [runTest("test2")] }, { toolResultIncludes: ["replacements"] }),
    replyExchange(MODEL, { id: "06", text: ANSWER_FIXED }, { toolResultIncludes: ["PASS add(2, 3) = 5"] })
  ];
}
