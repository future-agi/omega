// The stand-in coding agent the "Supervise CLI coding agents" example launches, and the throwaway
// checkout it edits. A real coding-agent CLI goes in its place: anything that reads a task on stdin,
// changes files in its working directory and prints what it did.
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A Node program for `node -e`. It understands one task, "rename <a> to <b> in <file>", and edits
 * the file in its working directory. A task it cannot do fails with exit 2, except one that asks to
 * rewrite something, which never finishes (a runaway). It also reports whether it can see
 * OPENAI_API_KEY, to show which variables reach a worker.
 */
export const CODING_AGENT = [
  "const fs = require('node:fs');",
  "let task = '';",
  "process.stdin.on('data', (chunk) => (task += chunk));",
  "process.stdin.on('end', () => {",
  "  const m = /^rename (\\w+) to (\\w+) in (\\S+)$/.exec(task.trim());",
  "  if (!m) {",
  "    if (/rewrite/.test(task)) return setInterval(() => {}, 1000);",
  "    console.error('cannot do: ' + task.trim());",
  "    process.exit(2);",
  "  }",
  "  const [, from, to, file] = m;",
  "  const source = fs.readFileSync(file, 'utf8');",
  "  fs.writeFileSync(file, source.split(from).join(to));",
  "  console.log('edited ' + file + ': ' + (source.split(from).length - 1) + ' replacement(s)');",
  "  console.log('OPENAI_API_KEY visible: ' + (process.env.OPENAI_API_KEY ? 'yes' : 'no'));",
  "});"
].join("\n");

/** A fresh checkout with one file for the agent to edit. */
export function demoCheckout(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-coder-")));
  writeFileSync(join(root, "price.js"), "export const formatPrice = (n) => `$${n}`;\nformatPrice(3);\n");
  return root;
}
