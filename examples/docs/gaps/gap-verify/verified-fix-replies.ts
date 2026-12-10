// The recorded model turns of the verified-fix example, served by content (routed replay): each
// reply is chosen from what the request shows, its system prompt and its last user message. The
// verifier and the refuter return the check scripts a model would author; the example runs them.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export const UNDERSTANDING = {
  requirements: [
    "applyDiscount(100, 15) returns 85",
    "prices rounded to cents: applyDiscount(19.99, 10) returns 17.99",
    "a percent over 100 never makes the price negative"
  ],
  ambiguities: ["rounded to cents: half up or truncate? 19.99 at 10 percent must give 17.99"],
  howVerified: ["import discount.mjs and compare the exact numbers"],
  edgeCases: ["a percent above 100", "a price of 0"]
};

export const PLAN_V1 = [
  "Compute price * (1 - percent / 100) in applyDiscount so applyDiscount(100, 15) returns 85",
  "Return prices rounded to cents so applyDiscount(19.99, 10) returns 17.99"
];
export const PLAN_V2 = [...PLAN_V1, "Clamp at zero so a percent over 100 never makes the price negative"];

export const FIX_A = [
  "export function applyDiscount(price, percent) {",
  "  const discounted = price * (1 - percent / 100);",
  "  return Math.max(0, Math.round(discounted * 100) / 100);",
  "}",
  ""
].join("\n");
export const FIX_B =
  "export const applyDiscount = (price, percent) => Math.round(price * (100 - percent)) / 100;\n";

export const VERIFY_SCRIPT = [
  "#!/usr/bin/env bash",
  "node --input-type=module -e '",
  'import { applyDiscount } from "./discount.mjs";',
  "for (const [price, percent, want] of [[100, 15, 85], [19.99, 10, 17.99]]) {",
  "  const got = applyDiscount(price, percent);",
  "  if (got !== want) {",
  "    console.log(`REALITY_VERDICT: FAIL: applyDiscount(${price}, ${percent}) = ${got}, want ${want}`);",
  "    process.exit(0);",
  "  }",
  "}",
  'console.log("REALITY_VERDICT: PASS");',
  "'",
  ""
].join("\n");

export const REFUTE_SCRIPT = [
  "#!/usr/bin/env bash",
  "node --input-type=module -e '",
  'import { applyDiscount } from "./discount.mjs";',
  "for (const [price, percent] of [[50, 150], [0, 10], [10, 100]]) {",
  "  const got = applyDiscount(price, percent);",
  "  if (!(got >= 0)) {",
  "    console.log(`REALITY_VERDICT: FAIL: applyDiscount(${price}, ${percent}) = ${got}, want >= 0`);",
  "    process.exit(0);",
  "  }",
  "}",
  'console.log("REALITY_VERDICT: PASS");',
  "'",
  ""
].join("\n");

export const VERIFY_PROMPT = "TASK CONTRACT (what the deliverable must satisfy):";
export const REFUTE_PROMPT = "TASK CONTRACT (what the deliverable claims to satisfy";

const fenced = (script: string): ReplyOptions => ({ text: "```bash\n" + script + "```" });

/** Every model call of the example, by what the request shows. */
export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const task = lastUserText(view);
    if (view.system.startsWith("You are a meticulous engineer")) {
      return { text: JSON.stringify(UNDERSTANDING) };
    }
    if (view.system.startsWith("Plan the fix")) {
      return { text: (task.includes("STAY-ON-TRACK") ? PLAN_V2 : PLAN_V1).join("\n") };
    }
    if (view.system.startsWith("You fix discount.mjs")) {
      const oneLine = task.includes("one-line applyDiscount");
      if (view.toolResults.length === 0) {
        const source = oneLine ? FIX_B : FIX_A;
        return { toolCalls: [{ id: oneLine ? "c_b" : "c_a", name: "write_module", arguments: { source } }] };
      }
      return {
        text: oneLine
          ? "Done: applyDiscount is one line now."
          : "Fixed: applyDiscount applies the percent, rounds to cents and never goes below zero."
      };
    }
    // The gate sends its authoring prompt as the user message; built-in providers drop its system
    // prompt (the request carries it only on `agent.instructions`), so route on the user text.
    if (task.startsWith(VERIFY_PROMPT)) return fenced(VERIFY_SCRIPT);
    if (task.startsWith(REFUTE_PROMPT)) return fenced(REFUTE_SCRIPT);
    throw new Error(`no recorded turn for system prompt: ${view.system.slice(0, 80)}`);
  };
}
