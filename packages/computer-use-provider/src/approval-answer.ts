/**
 * What an approver's `approved` says. It is typed as a boolean, but a form post or a plain JavaScript handler hands over
 * text, and text such as `"false"` is truthy. The same words as in core's own reading (its approval-answer.ts, which is internal).
 */
const YES = new Set(
  "true 1 yes y on ok okay approve approved allow allowed accept accepted".split(" "),
);
const NO = new Set(
  "false 0 no n off deny denied reject rejected decline declined refuse refused null undefined".split(
    " ",
  ),
);

/** `"yes"` runs the action. `"no"` and `"unclear"` do not; an unclear answer is one the approver should hear about. */
export function approvalAnswer(value: unknown): "yes" | "no" | "unclear" {
  if (value === true || value === 1) return "yes";
  if (!value) return "no";
  if (typeof value !== "string") return "unclear";
  const word = value.trim().toLowerCase();
  if (YES.has(word)) return "yes";
  return word === "" || NO.has(word) ? "no" : "unclear";
}
