// The command behind the "What happens" table on the structured-output page: runs failures.ts
// against the recorded replies of each case (the first reply, then the repair turn's when there is
// one) and prints what runJson did with them.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { main as failures } from "./failures.ts";
import { reply } from "./replies.ts";

/** Each case: a label and the replies the model sends for one runJson call. */
export const CASES: readonly (readonly [string, readonly string[]])[] = [
  ["valid JSON", ['{"category":"bug"}']],
  ["JSON in one fenced block", ['```json\n{"category":"billing"}\n```']],
  ["JSON after prose", ['Here you go: {"category":"bug"}']],
  ["a value outside the enum, then a valid repair", ['{"category":"feature"}', '{"category":"bug"}']],
  ["prose, twice", ["It looks like a bug.", "Still a bug."]],
  ["a value outside the enum, twice", ['{"category":"feature"}', '{"category":"feature"}']],
  ["valid, but parse throws", ['{"category":"other"}']],
  ["empty, twice", ["", ""]]
];

export async function main(): Promise<string[]> {
  const texts = CASES.flatMap(([, replies]) => replies);
  const exchanges = texts.map((text, index) => reply(text, `${index + 1}`));
  const { result } = await withReplay({ exchanges }, () => failures(CASES.length));
  // The JSON parser's own message differs between Node versions, so the table stops before it.
  const stable = (outcome: string) =>
    outcome.replace(/(parsing failed:) .*/, "$1 <the parser's message>");
  return CASES.flatMap(([label], index) => [`${label}:`, `  ${stable(result[index]!)}`]);
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
