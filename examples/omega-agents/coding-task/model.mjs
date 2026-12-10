/**
 * The coding example's scripted model. It plays the lead agent and the test-reader specialist with no
 * key, and every reply is a function of what the request shows, never of a call counter. That is what
 * lets a second process resume the run: it builds a fresh model, and the stored conversation alone
 * says where the work stands.
 */
import { call, firstUserText, hasResult, resultJson, resultText } from "../_shared/support.mjs";

/** What the onboarding session asks the agent to remember about this project. */
export const PROJECT_NOTE = "slug-kit: run the tests from the project folder with node --test. The tests in test/ are the specification.";

export const PLAN = ["Read the tests and the code", "Fix src/slugify.mjs", "Hand the fix to a reviewer"];

export const SOURCE_PATH = "src/slugify.mjs";
export const TEST_PATH = "test/slugify-cases.mjs";

/** The bug, and its fix: one exact replacement in the source file. */
export const BUGGY_LINE = 'return title.toLowerCase().replace(/[^a-z0-9]+/g, "-");';
export const FIXED_LINE = 'return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");';

export const TEST_READER = {
  name: "test-reader",
  description: "Lists the cases a test file checks",
  instructions: "Read the test file named in your task. Answer on one line: CASES: <input> -> <expected> | <input> -> <expected> ..."
};

/** Answers every model call of the example: the lead agent and the test reader. */
export function codingReply(request) {
  return request.agent.id === TEST_READER.name ? testReader(request) : lead(request);
}

function lead(request) {
  if (firstUserText(request).startsWith("Remember")) {
    return hasResult(request, "remember")
      ? "Noted for later sessions."
      : { toolCalls: [call("remember", "memory_remember", { content: PROJECT_NOTE })] };
  }
  // 1. Plan.
  if (!hasResult(request, "plan-1")) {
    return { toolCalls: PLAN.map((title, index) => call(`plan-${index + 1}`, "omega_todo", { action: "add", title })) };
  }
  // 2. Recall the project's conventions, have the test reader list the cases, and read the code.
  if (!hasResult(request, "recall")) {
    return {
      toolCalls: [
        call("recall", "memory_recall", { query: "tests" }),
        call("cases", "omega_delegate", { agent: TEST_READER.name, task: `Read ${TEST_PATH} and list every input with its expected slug.` }),
        call("source", "file_read", { path: SOURCE_PATH })
      ]
    };
  }
  // 3. The expected slugs never start or end with a dash, and the code leaves them there: propose a
  //    regression test and the fix. Both are writes, so each goes to the approval policy.
  if (!hasResult(request, "fix")) {
    const cases = [...String(resultJson(request, "cases")?.output ?? "").matchAll(/"([^"]*)" -> "([^"]*)"/g)];
    const source = String(resultJson(request, "source")?.content ?? "");
    const trimmed = cases.length > 0 && cases.every(([, , slug]) => !slug.startsWith("-") && !slug.endsWith("-"));
    if (!trimmed || !source.includes(BUGGY_LINE)) return "I could not find the bug.";
    // The regression test comes first: the policy denies it at once, before the source edit stops the turn.
    return {
      toolCalls: [
        call("regression-test", "workspace_edit", {
          path: TEST_PATH,
          oldText: 'test("ignores surrounding spaces"',
          newText: 'test("trims dashes left by symbols", () => {\n  assert.equal(slugify("--Draft--"), "draft");\n});\n\ntest("ignores surrounding spaces"'
        }),
        call("fix", "workspace_edit", { path: SOURCE_PATH, oldText: BUGGY_LINE, newText: FIXED_LINE })
      ]
    };
  }
  // 4. Close the plan, then report what happened, including what was refused.
  const open = (resultJson(request, "plan-3")?.items ?? []).filter((item) => item.status !== "completed");
  if (!hasResult(request, "done-1") && open.length > 0) {
    return { toolCalls: open.map((todo, index) => call(`done-${index + 1}`, "omega_todo", { action: "complete", id: todo.id })) };
  }
  const fixed = resultJson(request, "fix")?.replaced === 1;
  const testRefused = resultJson(request, "regression-test")?.approval === "rejected";
  const note = (resultJson(request, "recall")?.results ?? [])[0]?.content ?? "";
  const check = /node --test/.test(note) ? " Check it with node --test, as the project notes say." : "";
  return (fixed ? "Fixed src/slugify.mjs: it now trims the dashes left at both ends." : `The fix did not apply: ${resultText(request, "fix")}`) +
    (testRefused ? " The regression test was not added: test/ is not mine to change." : "") + check;
}

function testReader(request) {
  const file = /test\/[\w.-]+\.mjs/.exec(firstUserText(request))?.[0];
  if (!hasResult(request, "read")) return { toolCalls: [call("read", "file_read", { path: file })] };
  const text = String(resultJson(request, "read")?.content ?? "");
  const cases = [...text.matchAll(/slugify\("([^"]*)"\), "([^"]*)"/g)].map(([, input, slug]) => `"${input}" -> "${slug}"`);
  return `CASES: ${cases.join(" | ")}`;
}
