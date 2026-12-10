// The command behind the Tool forge page's "any provider" output block: any-provider.ts against two
// recorded Anthropic replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tool-forge/any-provider-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./any-provider.ts";

const MODEL = "anthropic:claude-sonnet-4-6";

const NAIVE =
  "function iso_week(input) { const [y, m, d] = input.date.split('-').map(Number); " +
  "const day = (Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 1)) / 86400000 + 1; " +
  "return { week: Math.ceil(day / 7) }; }";
export const ISO =
  "function iso_week(input) { const [y, m, d] = input.date.split('-').map(Number); " +
  "const t = new Date(Date.UTC(y, m - 1, d)); const day = t.getUTCDay() || 7; " +
  "t.setUTCDate(t.getUTCDate() + 4 - day); const start = Date.UTC(t.getUTCFullYear(), 0, 1); " +
  "return { week: Math.ceil(((t.getTime() - start) / 86400000 + 1) / 7) }; }";

/** Round 1: a day-count tool with ISO tests. Then the diagnosis patches the code. */
export const RECORDED = [
  replyExchange(
    MODEL,
    {
      id: "01",
      text: JSON.stringify({
        code: NAIVE,
        description: "The ISO 8601 week number of a YYYY-MM-DD date.",
        tests: [
          { name: "new year 2026", input: { date: "2026-01-01" }, assertion: "equals", expected: { week: 1 } },
          { name: "new year 2027", input: { date: "2027-01-01" }, assertion: "equals", expected: { week: 53 } },
          { name: "late december", input: { date: "2024-12-30" }, assertion: "equals", expected: { week: 1 } }
        ],
        inputSchema: { date: { type: "string", description: "YYYY-MM-DD" } }
      })
    },
    { tools: ["web_search", "web_fetch"], userIncludes: ["capability: iso_week"] }
  ),
  replyExchange(
    MODEL,
    {
      id: "02",
      text: JSON.stringify({
        kind: "fix-tool",
        explanation: "ISO weeks start on Monday, and week 1 is the week that holds the first Thursday.",
        patchedCode: ISO
      })
    },
    { tools: ["web_search", "web_fetch"], userIncludes: ["new year 2027, late december"] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => example());
}

if (process.argv[1] === import.meta.filename) await main();
