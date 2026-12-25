/** Ordinary lines with sums, tests and here-documents beside the words of a deployment run without a question. */
import { expect, it } from "vitest";
import { createOmegaWorkerCommandApproval } from "./worker-command-approval.js";

it.each([
  "omega deploy --help",
  "echo $((1 + 2)); omega status",
  "x=$[ 1 + 2 ]; echo $x",
  "if ((x > 1)); then omega status; fi",
  "((n++)); echo deploy $n",
  "[[ $x == omega || $y == deploy ]] && echo a",
  "echo $((1 +\n 2 # deploy\n))",
  "git commit -m \"$(cat <<'EOF'\nfix: it's in the deploy docs\nEOF\n)\"",
  "o=a.txt; n=$((n + 1)); cat $o",
])("%j", (command) => {
  for (const policy of [undefined, {}, { allow: ["*"] }]) {
    expect(
      createOmegaWorkerCommandApproval({ command, ...(policy === undefined ? {} : { policy }) })
        .decision,
    ).toBe("allowed");
  }
});
