/**
 * What an approval's `approved` value says. It is typed as a boolean, but a form post, a query string or a plain
 * JavaScript handler hands over text, and text such as `"false"` is truthy. Internal: not exported from the package index.
 */

const YES = new Set([
  "true",
  "1",
  "yes",
  "y",
  "on",
  "ok",
  "okay",
  "approve",
  "approved",
  "allow",
  "allowed",
  "accept",
  "accepted",
]);
const NO = new Set([
  "false",
  "0",
  "no",
  "n",
  "off",
  "deny",
  "denied",
  "reject",
  "rejected",
  "decline",
  "declined",
  "refuse",
  "refused",
  "null",
  "undefined",
]);

/** `"yes"` runs the call. `"no"` and `"unclear"` do not; an unclear answer is one the reader should name. */
export function approvalAnswer(value: unknown): "yes" | "no" | "unclear" {
  if (value === true || value === 1) return "yes";
  if (!value) return "no";
  if (typeof value !== "string") return "unclear";
  const word = value.trim().toLowerCase();
  return YES.has(word) ? "yes" : word === "" || NO.has(word) ? "no" : "unclear";
}
