// CommandSubagentRunnerOptions: defaultTimeoutMs and previewChars. The limit a run gets when
// neither the run nor the profile sets one, and how much output the evidence keeps.
import { rmSync } from "node:fs";
import { CommandSubagentRunner, createShellSubagentProfile } from "@omega/core";
import { node, workspace } from "../workspace.ts";

export async function main() {
  const { root, sandbox } = workspace();
  const runner = new CommandSubagentRunner({ defaultTimeoutMs: 300, previewChars: 12 }); // (1)
  const hang = createShellSubagentProfile({ id: "stuck", ...node("setInterval(() => {}, 1000)") });
  const talk = createShellSubagentProfile({ id: "long", ...node("console.log('x'.repeat(40))") });

  const byRunner = await runner.run({ task: "wait", profile: hang, sandbox }); // (2)
  const shorter = { ...hang, timeoutMs: 150 };
  const byProfile = await runner.run({ task: "wait", profile: shorter, sandbox });
  const long = await runner.run({ task: "Print forty characters, please", profile: talk, sandbox });
  const plain = await new CommandSubagentRunner().run({ task: "print", profile: talk, sandbox });
  rmSync(root, { recursive: true, force: true });
  return {
    byRunner: `${byRunner.status} after ${byRunner.timeoutMs} ms`,
    byProfile: `${byProfile.status} after ${byProfile.timeoutMs} ms`,
    defaultLimit: plain.timeoutMs, // (3)
    preview: long.evidence.stdoutPreview, // (4)
    taskPreview: long.evidence.taskPreview,
    fullStdoutBytes: long.evidence.stdoutBytes,
    fullStdoutKept: long.stdout.trim().length
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
