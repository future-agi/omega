#!/usr/bin/env node
/**
 * A stand-in for an external CLI agent (cookbook 52): a code reviewer that reads the change it
 * should review on stdin and prints its findings. Omega treats any command like this as a
 * subagent, whether it is this script, a coding-agent CLI or a shell pipeline.
 *
 *   --strict   exit 2 when there are findings (a failing review)
 *   --hang     never finish (a runaway worker, for timeouts and cancellation)
 *
 * It also reports its REVIEW_STYLE (set by the profile) and whether it can see FAKE_API_KEY, so
 * the cookbook can show which environment variables reach a subagent.
 */
const flags = new Set(process.argv.slice(2));

if (flags.has("--hang")) {
  setInterval(() => {}, 1_000);
} else {
  let change = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    change += chunk;
  });
  process.stdin.on("end", () => {
    const findings = [];
    if (/TODO/.test(change)) findings.push("unresolved TODO");
    if (/console\.log/.test(change)) findings.push("debug logging left in");
    const lines = [
      `REVIEW ${change.split("\n")[0]}`,
      ...findings.map((finding) => `- ${finding}`),
      `VERDICT ${findings.length > 0 ? "changes-requested" : "approve"}`,
      `style: ${process.env.REVIEW_STYLE ?? "default"}`,
      `parent secret visible: ${process.env.FAKE_API_KEY !== undefined ? "yes" : "no"}`
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    process.exitCode = flags.has("--strict") && findings.length > 0 ? 2 : 0;
  });
}
