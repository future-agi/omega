// A manifest for a real coding CLI: Claude Code, run once per task in print mode. The flags after
// the command are the CLI's own, not Omega's; check them against `claude --help` for the version
// you run. Building the manifest and the profile starts nothing, so this needs no CLI and no key.
import { delegatedWorkerAdapterEnvironment } from "@omega/core";
import {
  createOmegaCodeWorkerAdapterManifest,
  createOmegaCodeWorkerAdapterSubagentProfile
} from "@omega/code-worker-adapter";

export const TASK = "Make the failing test in test/dates.test.ts pass.";

export function claudeCodeManifest(command = "claude") {
  return createOmegaCodeWorkerAdapterManifest({
    adapterId: "claude-code",
    name: "Claude Code",
    command, // (1)
    args: ["-p", "--permission-mode", "default"], // (2)
    taskDelivery: "args", // (3)
    envVarRefs: ["ANTHROPIC_API_KEY"], // (4)
    timeoutMs: 20 * 60_000
  });
}

export async function main(hostEnv: Record<string, string | undefined> = process.env) {
  const manifest = claudeCodeManifest();
  const env = delegatedWorkerAdapterEnvironment(manifest, hostEnv);
  const profile = createOmegaCodeWorkerAdapterSubagentProfile(manifest, { task: TASK, ...(env ? { env } : {}) });
  const argv = [profile.command, ...(profile.args ?? [])];
  const lines = [
    `runs: ${argv.map((arg) => (arg.includes(" ") ? JSON.stringify(arg) : arg)).join(" ")}`,
    `variables passed: ${Object.keys(profile.env ?? {}).join(", ") || "none"}`,
    `timeout: ${profile.timeoutMs} ms`
  ];
  for (const line of lines) console.log(line);
  return { manifest, profile, lines };
}

if (process.argv[1] === import.meta.filename) await main();
