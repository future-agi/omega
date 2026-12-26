/** Ordinary lines with a list in brackets, or with what looks like one, run without a question under a rule that names another program. */
import { expect, it } from "vitest";
import { createOmegaWorkerCommandApproval } from "./worker-command-approval.js";

it.each([
  "a=(b c)\necho a",
  'a=(\n  b # don\'t; do (this)\n  "c d"\n)\necho a',
  'a=("x\ny" z)\necho a',
  "a=($(ls; echo b) `ls | wc`)\necho a",
  "a=(<(ls) <(ls b))\necho a",
  "declare -A m=([k]=v [\"a;b\"]='c|d')\necho a",
  "a=(b\\;c d\\ e)\necho a",
  'a=(${x:-"b;c"} "${y[@]}")\necho "a\nb"',
  "a=(b)\ncat <<E\nit's\nE\necho a",
  "grep -E 'x=(a|b' f\necho \"a\nb\"",
  '$x=(Get-Item a; b "c\nd")\nls',
  "x=$(((1 + 2) << 3))\necho $x",
  'if [[ $line =~ key=(a|b) ]]; then\n  echo "${BASH_REMATCH[1]}"\nfi',
  "[[ ( $x =~ k=(a|b) ) && -n $y ]]\nls",
  "shopt -s extglob\na=(!(x|y) *.@(js|ts))\nls",
  "f=(src/!(test)/*.ts) # not the tests; no 'x'\nls",
  "files=(*.txt(N)); for f in $files; do echo $f; done\nls",
  "a=(**/*(.om[1,3])) > out.txt\nprint $a",
])("%j", (command) => {
  for (const policy of [undefined, { deny: ["zprogram"] }]) {
    expect(
      createOmegaWorkerCommandApproval({ command, ...(policy === undefined ? {} : { policy }) })
        .decision,
    ).toBe("allowed");
  }
});
