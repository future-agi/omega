// The one recorded model turn of the smallest example: the check script a verifier model writes.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export const CHECK = [
  "#!/usr/bin/env bash",
  "node -e '",
  'const invoice = JSON.parse(require("fs").readFileSync("invoice.json", "utf8"));',
  "const sum = invoice.lines.reduce((a, b) => a + b, 0);",
  "console.log(invoice.total === sum",
  '  ? "REALITY_VERDICT: PASS"',
  "  : `REALITY_VERDICT: FAIL: total is ${invoice.total} but the lines sum to ${sum}`);",
  "'",
  ""
].join("\n");

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    if (lastUserText(view).startsWith("TASK CONTRACT (what the deliverable must satisfy):")) {
      return { text: "```bash\n" + CHECK + "```" };
    }
    throw new Error(`no recorded turn for: ${lastUserText(view).slice(0, 80)}`);
  };
}
