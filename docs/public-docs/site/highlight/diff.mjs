/**
 * @module highlight/diff
 *
 * Unified diffs (`diff`, `patch`), line by line: an added line is `t-add`, a removed
 * line `t-del`, a hunk header (`@@ -1,4 +1,5 @@`) `t-o`, and the file headers (`diff`,
 * `index`, `---`, `+++`) `t-c`. Context lines stay plain. The classes cover the line's
 * text, not its newline.
 */

import { languageFrom } from "./_scan.mjs";

const FILE_HEADER = /^(?:diff |index |--- |\+\+\+ |new file mode |deleted file mode |similarity index |rename (?:from|to) )/;

function lexDiff(code, tokens) {
  code.split("\n").forEach((line, index) => {
    if (index > 0) tokens.push(null, "\n");
    if (FILE_HEADER.test(line)) tokens.push("t-c", line);
    else if (line.startsWith("@@")) tokens.push("t-o", line);
    else if (line.startsWith("+")) tokens.push("t-add", line);
    else if (line.startsWith("-")) tokens.push("t-del", line);
    else tokens.push(null, line);
  });
}

export const language = languageFrom(["diff", "patch"], lexDiff);
