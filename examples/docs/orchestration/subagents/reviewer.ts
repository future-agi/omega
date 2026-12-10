// The stand-in worker the subagent examples launch: a Node one-liner that reads a diff from stdin
// and prints a short review. Any program that reads a task on stdin and prints a result will do.
export const REVIEWER = [
  "let task = '';",
  "process.stdin.on('data', (chunk) => (task += chunk));",
  "process.stdin.on('end', () => {",
  "  console.log('REVIEW ' + task.trim());",
  "  console.log(task.includes('TODO') ? 'VERDICT changes-requested' : 'VERDICT approved');",
  "  console.log('style: ' + (process.env.REVIEW_STYLE ?? 'none'));",
  "  console.log('parent secret visible: ' + (process.env.PARENT_SECRET ? 'yes' : 'no'));",
  "});"
].join("\n");
