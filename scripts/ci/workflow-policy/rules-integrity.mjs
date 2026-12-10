// Integrity rule of the workflow policy: nothing in a workflow or a local action tells a workflow
// scanner to look away (fix round 2; the class of round 1's `gitleaks:allow`).
//
//   scanner-suppression-comment  no ShellCheck `disable=` directive and no zizmor `ignore` comment, on
//                                any line of a workflow or action file
//
// ShellCheck has no switch that disregards its in-script directives, so a `# shellcheck disable=SC2086`
// line in a `run:` script silences the ShellCheck check actionlint runs; only refusing it closes that
// path. zizmor runs with --no-ignores (scripts/ci/security/adapters.mjs), so its `# zizmor: ignore[...]`
// comments hide nothing there; the rule refuses them too, so no file reads as if a finding had been
// accepted. A workflow finding is fixed, never accepted: the baseline holds none.
const DIRECTIVES = [
  [/\bshellcheck\b[^\n]*\bdisable\s*=/i, "a ShellCheck disable directive, which silences actionlint's ShellCheck check"],
  [/\bzizmor\s*:\s*ignore\b/i, "a zizmor ignore comment"],
];

export const scannerSuppressionComment = {
  id: "scanner-suppression-comment",
  appliesTo: ["workflow", "action"],
  check(doc) {
    const out = [];
    doc.lines.forEach((text, index) => {
      for (const [pattern, what] of DIRECTIVES) {
        if (pattern.test(text)) out.push({ rule: this.id, file: doc.file, line: index + 1, message: `${what}; fix the finding instead (a workflow finding is never accepted)` });
      }
    });
    return out;
  },
};

export const INTEGRITY_RULES = [scannerSuppressionComment];
