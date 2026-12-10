// SandboxPolicy.inheritEnv, env and secretEnv: which variables a command sees. A command's own
// `env` is applied last and wins.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, type SandboxPolicy } from "@omega/core";

const SHOW = 'echo "DEMO_TOKEN=${DEMO_TOKEN:-unset} REGION=${REGION:-unset}"';

export async function main() {
  process.env.DEMO_TOKEN = "demo-token"; // (1)
  const root = await mkdtemp(join(tmpdir(), "omega-env-"));
  const policies: [string, Omit<SandboxPolicy, "mode" | "root">][] = [
    ["inheritEnv unset", {}],
    ["inheritEnv: true", { inheritEnv: true }],
    ["+ secretEnv, env", { secretEnv: ["DEMO_TOKEN"], env: { REGION: "eu" } }]
  ];
  const lines: string[] = [];
  try {
    for (const [label, policy] of policies) {
      const sandbox = new LocalSandbox({ mode: "local", root, ...policy });
      const result = await sandbox.run({ command: "bash", args: ["-c", SHOW] });
      lines.push(`${label.padEnd(18)} ${result.stdout.trim()}`);
    }
    const eu = new LocalSandbox({ mode: "local", root, env: { REGION: "eu" } });
    const override = { command: "bash", args: ["-c", SHOW], env: { REGION: "us" } }; // (2)
    const result = await eu.run(override);
    lines.push(`${"command env".padEnd(18)} ${result.stdout.trim()}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
