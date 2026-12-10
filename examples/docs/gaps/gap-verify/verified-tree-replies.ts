// The recorded model turns of the verified-tree example, served by content (routed replay), because
// the two parts of the tree call the model at the same time. The publisher writes files through its
// tool; the verifier returns a check script per node, which the example really runs; the decomposer
// returns the split.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";
import { GOAL } from "./verified-tree.ts";

export const MODEL = "openai:gpt-4o-mini";
export const PRICES_GOAL =
  "Write prices.json mapping every SKU of catalog.json to an integer price in cents. " +
  "Done when: every SKU is present and each value equals round(usd * 100).";
export const SUMMARY_GOAL =
  "Write summary.txt with the catalog total in cents, computed from catalog.json. " +
  "Done when: the number equals the sum of round(usd * 100) over the catalog.";

const check = (body: string[]): string =>
  ["#!/usr/bin/env bash", "node -e '", 'const fs = require("fs");', ...body, "'", ""].join("\n");
const cents = 'const cents = (usd) => Math.round(usd * 100);';
const catalog = 'const catalog = JSON.parse(fs.readFileSync("catalog.json", "utf8"));';

export const ROOT_CHECK = check([
  'if (!fs.existsSync("prices.json") || !fs.existsSync("summary.txt")) {',
  '  console.log("REALITY_VERDICT: INSUFFICIENT: prices.json and summary.txt do not exist yet");',
  "} else {",
  '  const prices = Object.values(JSON.parse(fs.readFileSync("prices.json", "utf8")));',
  "  const sum = prices.reduce((a, b) => a + b, 0);",
  '  const total = Number(fs.readFileSync("summary.txt", "utf8").trim());',
  "  console.log(sum === total",
  '    ? "REALITY_VERDICT: PASS"',
  "    : `REALITY_VERDICT: FAIL: summary.txt says ${total}, prices.json adds up to ${sum}`);",
  "}"
]);
export const PRICES_CHECK = check([
  cents,
  catalog,
  'const prices = JSON.parse(fs.readFileSync("prices.json", "utf8"));',
  "const bad = catalog.find((item) => prices[item.sku] !== cents(item.usd));",
  "console.log(bad === undefined",
  '  ? "REALITY_VERDICT: PASS"',
  "  : `REALITY_VERDICT: FAIL: ${bad.sku} is ${prices[bad.sku]}, want ${cents(bad.usd)}`);"
]);
export const SUMMARY_CHECK = check([
  cents,
  catalog,
  "const want = catalog.reduce((sum, item) => sum + cents(item.usd), 0);",
  'const got = Number(fs.readFileSync("summary.txt", "utf8").trim());',
  "console.log(got === want",
  '  ? "REALITY_VERDICT: PASS"',
  "  : `REALITY_VERDICT: FAIL: summary.txt says ${got}, the catalog totals ${want} cents`);"
]);

const write = (id: string, path: string, content: string): ReplyOptions => ({
  toolCalls: [{ id, name: "write_file", arguments: { path, content } }]
});

function publisher(view: ModelRequestView): ReplyOptions {
  const task = lastUserText(view);
  const turn = view.toolResults.length;
  if (task.startsWith(GOAL)) return { text: "This needs the prices first. I wrote no files yet." };
  if (task.startsWith(PRICES_GOAL)) {
    if (turn === 0) return write("c_p", "prices.json", '{"A1":450,"B2":1200,"C3":99}');
    return { text: "Wrote prices.json." };
  }
  if (task.startsWith(SUMMARY_GOAL)) {
    // First attempt truncates 0.99 * 100 to 98; the retry reads the check's evidence and rounds.
    const retry = task.includes("YOUR PREVIOUS ATTEMPT WAS REJECTED");
    if (turn === 0) return write(retry ? "c_s2" : "c_s1", "summary.txt", retry ? "1749" : "1748");
    return { text: "Wrote summary.txt." };
  }
  throw new Error(`no recorded publisher turn for: ${task.slice(0, 80)}`);
}

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const task = lastUserText(view);
    if (view.system.startsWith("You publish price files")) return publisher(view);
    if (task.startsWith("Decompose this goal")) {
      return { text: JSON.stringify([{ goal: PRICES_GOAL }, { goal: SUMMARY_GOAL }]) };
    }
    if (task.startsWith("TASK CONTRACT (what the deliverable must satisfy):")) {
      const goal = task.split("\n")[1] ?? "";
      const script = goal.startsWith(PRICES_GOAL) ? PRICES_CHECK
        : goal.startsWith(SUMMARY_GOAL) ? SUMMARY_CHECK
        : ROOT_CHECK;
      return { text: "```bash\n" + script + "```" };
    }
    throw new Error(`no recorded turn for: ${task.slice(0, 80)}`);
  };
}
