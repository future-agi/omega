// The output block under "What is checked": runs validation.ts against recorded OpenAI replies (no
// key). Each call's reply and its repair are refused; the script prints each error, one violation a line.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main as example } from "./validation.ts";

const BROKEN = '{"sku":"banana","quantity":0,"tags":["a","b","c"],"status":"pending","extra":true}';
const PATTERN_ONLY = '{"sku":"banana","quantity":3,"tags":[],"status":"open"}';
export const RECORDED = [reply(BROKEN, "01"), reply(BROKEN, "02"), reply(PATTERN_ONLY, "03"), reply(PATTERN_ONLY, "04")];

const PREFIX = "Structured output failed validation: ";
const violations = (message: unknown) => String(message).slice(PREFIX.length).split("; ").map((each) => `  ${each}`);

export async function main(): Promise<string[]> {
  const { result } = await withReplay({ exchanges: RECORDED }, example);
  return ["broken:", ...violations(result.broken), "patternOnly:", ...violations(result.patternOnly)];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
