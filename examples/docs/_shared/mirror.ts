/**
 * Keeps a live test's copy of a page example honest.
 *
 * A page example names a vendor model in the lines the page includes, so its live test cannot import
 * it and swap the model without changing what the reader sees. The live test copies the example
 * instead, and declares the fragments it copied: the agent's name and instructions, its tools, its
 * inputs, its prices. `mirrorGaps` checks that each fragment is still in the example AND in the live
 * test's own code, with whitespace collapsed. A test that calls it needs no model and no key, so the
 * snippet runner runs it in CI: an edit to the page example that the live copy did not follow fails
 * there, instead of leaving the live test exercising old code.
 *
 * Only the live test's code above the `MIRROR-CHECK` marker counts, so the fragment list below it
 * cannot match itself.
 */
import { readFileSync } from "node:fs";

const flat = (text: string): string => text.replace(/\s+/g, " ");

/** Each fragment missing from `example` or from `liveTest`'s code above `MIRROR-CHECK`, with where. */
export function mirrorGaps(example: URL, liveTest: URL, fragments: readonly string[]): string[] {
  const exampleText = flat(readFileSync(example, "utf8"));
  const liveText = readFileSync(liveTest, "utf8");
  const marker = liveText.indexOf("MIRROR-CHECK");
  if (marker < 0) return ["the live test has no MIRROR-CHECK marker"];
  const liveCode = flat(liveText.slice(0, marker));
  const gaps: string[] = [];
  for (const fragment of fragments) {
    const wanted = flat(fragment);
    if (!exampleText.includes(wanted)) gaps.push(`not in the page example any more: ${fragment}`);
    if (!liveCode.includes(wanted)) gaps.push(`not in the live test's copy: ${fragment}`);
  }
  return gaps;
}
