// Components "Verification": run the checks a task states. An extractor model reads only the task
// and proposes a contract; the parser keeps only what the task text really says; the module writes
// the shell check itself; each verification runs in a fresh copy of the workspace that is removed
// afterwards; the verdict is what that check did.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalSandbox,
  createExecutedAdversarialVerifier,
  runAgent,
  type SpecVerificationAttempt
} from "@omega/core";

export const TASK =
  "Fix summarize.mjs in /app. Running `node summarize.mjs` in /app must print total=42.";
export const BROKEN = "console.log(`total=${[20, 21].reduce((a, b) => a + b)}`);\n";
export const FIXED = "console.log(`total=${[20, 22].reduce((a, b) => a + b)}`);\n";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const workspace = mkdtempSync(join(tmpdir(), "spec-app-"));
  writeFileSync(join(workspace, "summarize.mjs"), BROKEN);
  const opened: string[] = [];

  const beginAttempt = async (): Promise<SpecVerificationAttempt> => { // (1)
    const copy = mkdtempSync(join(tmpdir(), "spec-attempt-"));
    cpSync(workspace, copy, { recursive: true });
    const sandbox = new LocalSandbox({ mode: "local", root: copy });
    opened.push(copy);
    return {
      workspaceRoot: copy, // (2)
      exec: async (command, timeoutMs = 20_000) => {
        const ran = await sandbox.run({ command: "bash", args: ["-c", command], timeoutMs });
        return { stdout: ran.stdout, stderr: ran.stderr, exitCode: ran.exitCode };
      },
      dispose: async () => rmSync(copy, { recursive: true, force: true })
    };
  };
  const verifier = createExecutedAdversarialVerifier({
    generate: async ([system, user]) => { // (3)
      const extractor = { name: "Extractor", instructions: system!.content, model };
      return String((await runAgent(extractor, user!.content)).content);
    },
    beginAttempt,
    onError: "block"
  });

  const lines: string[] = [];
  for (const [label, source] of [["broken", BROKEN], ["fixed", FIXED]] as const) {
    writeFileSync(join(workspace, "summarize.mjs"), source);
    const verdict = await verifier.verify({ task: TASK, claimedSolution: "Done." }); // (4)
    const flaw = verdict.refutation?.split("\n")[0];
    lines.push(`${label.padEnd(7)} accept ${verdict.accept}, ${verdict.verdict}, ` +
      `executed ${verdict.executedVerificationStatus}${flaw ? `: ${flaw}` : ""}`);
  }
  lines.push(`attempts: ${opened.length} opened, each in its own copy, all removed`);
  for (const line of lines) console.log(line);
  return { lines, opened };
}

if (process.argv[1] === import.meta.filename) await main();
