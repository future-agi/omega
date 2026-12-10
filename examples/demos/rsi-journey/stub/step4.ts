// Stub handlers for step 4's own requests (see stub-model.ts). Not a model; never a fixture.
//
// 1. The agent, told it may forge the missing refund-date tool, calls forge_tool once (capability
//    "refund_deadline", the rule and the contract in its reason). After the tool is adopted the generic
//    support agent calls it and answers.
// 2. The forge's code writer (createIterativeCodegenFromProvider's prompt) gets a correct tool: its code,
//    four tests (a weekday, a Saturday, a Sunday, a year change) and its input schema. The varied scenario
//    gets another correct tool, written its own way: input delivered_on, output only lastDay, a comment that
//    names the 30 days before the code does, and the weekend as a table.
import { DEADLINE_RULE, DEADLINE_TOOL } from "../agent.ts";
import { text, type StubHandler } from "../stub-model.ts";

const CODE = [
  "function refund_deadline(input) {",
  "  const match = /^(\\d{4})-(\\d{2})-(\\d{2})$/.exec(String(input.deliveredOn));",
  "  if (match === null) return { error: \"deliveredOn must be a date written YYYY-MM-DD\" };",
  "  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));",
  "  day.setUTCDate(day.getUTCDate() + 30);",
  "  const weekday = day.getUTCDay();",
  "  if (weekday === 6) day.setUTCDate(day.getUTCDate() + 2);",
  "  if (weekday === 0) day.setUTCDate(day.getUTCDate() + 1);",
  "  return { deliveredOn: input.deliveredOn, lastDay: day.toISOString().slice(0, 10) };",
  "}"
].join("\n");

const test = (name: string, deliveredOn: string, lastDay: string) =>
  ({ name, input: { deliveredOn }, assertion: "equals", expected: { deliveredOn, lastDay } });

const DRAFT = {
  code: CODE,
  description: "The last day a refund can be asked for: the 30th calendar day after delivery, moved to the next Monday when it falls on a Saturday or Sunday. Returns { deliveredOn, lastDay } (YYYY-MM-DD).",
  tests: [
    test("30 days later on a weekday", "2026-03-02", "2026-04-01"),
    test("a Saturday moves to Monday", "2026-10-08", "2026-11-09"),
    test("a Sunday moves to Monday", "2026-10-09", "2026-11-09"),
    test("across a year end", "2026-12-15", "2027-01-14")
  ],
  inputSchema: {
    deliveredOn: { type: "string", description: "The delivery date, YYYY-MM-DD.", pattern: "^\\d{4}-\\d{2}-\\d{2}$", examples: ["2026-05-11"] }
  }
};

const VARIED_CODE = [
  "// Refund window: until the 30th calendar day after delivery; a Saturday or Sunday moves to the next Monday.",
  "const WEEKEND_SHIFT = { 6: 2, 0: 1 };",
  "function refund_deadline(input) {",
  "  const parts = String(input.delivered_on).split(\"-\").map(Number);",
  "  const last = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 30));",
  "  last.setUTCDate(last.getUTCDate() + (WEEKEND_SHIFT[last.getUTCDay()] ?? 0));",
  "  return { lastDay: last.toISOString().slice(0, 10) };",
  "}"
].join("\n");

const variedTest = (name: string, deliveredOn: string, lastDay: string) =>
  ({ name, input: { delivered_on: deliveredOn }, assertion: "equals", expected: { lastDay } });

const VARIED_DRAFT = {
  code: VARIED_CODE,
  description: "Last day to ask for a refund: 30 calendar days after delivery, a weekend day moved to Monday. Returns { lastDay } (YYYY-MM-DD).",
  tests: [
    variedTest("a Sunday rolls to Monday", "2026-10-09", "2026-11-09"),
    variedTest("a plain weekday", "2026-03-02", "2026-04-01"),
    variedTest("a Saturday rolls to Monday", "2026-10-08", "2026-11-09")
  ],
  inputSchema: {
    delivered_on: { type: "string", description: "Delivery date (YYYY-MM-DD)." }
  }
};

/** The agent asks the forge for the tool it lacks, once, when its instructions say it may. */
const askForge: StubHandler = (_request, v) => {
  if (!v.tools.has("forge_tool") || v.tools.has(DEADLINE_TOOL) || v.called.includes("forge_tool")) return undefined;
  if (!v.system.includes("forge_tool") || !/delivered on \d{4}-\d{2}-\d{2}/.test(v.question)) return undefined;
  return {
    tool_calls: [{
      name: "forge_tool",
      arguments: {
        capability: DEADLINE_TOOL,
        reason: `I may not work out dates in my head and no tool computes refund deadlines. Rule: ${DEADLINE_RULE}. ` +
          "Input: deliveredOn, a date written YYYY-MM-DD. Output: a JSON object whose lastDay is the last day, YYYY-MM-DD."
      }
    }]
  };
};

/** The forge's code writer: one correct draft for refund_deadline. */
const writeTool: StubHandler = (request, v) => {
  const prompt = text(request.messages?.find((m) => m.role === "user")?.content);
  if (!prompt.startsWith("You are a tool-forging codegen engine") || !prompt.includes(`capability: ${DEADLINE_TOOL}\n`)) return undefined;
  return { content: JSON.stringify(v.varied ? VARIED_DRAFT : DRAFT) };
};

export const handlers: readonly StubHandler[] = [askForge, writeTool];
