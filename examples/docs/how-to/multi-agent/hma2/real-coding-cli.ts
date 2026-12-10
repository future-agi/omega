// Variation of "Supervise CLI coding agents": the same supervisor runs a real coding-agent CLI,
// here Codex in non-interactive mode, with one key passed through and the shell's writes confined,
// where the OS allows, to the checkout and the CLI's own state directory. CI runs it against a
// stand-in `codex` on PATH, never the real CLI.
import { homedir } from "node:os";
import { join } from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile
} from "@omega/core";

export const codex = createShellSubagentProfile({
  id: "codex",
  name: "Codex",
  command: "codex",
  args: ["exec", "--sandbox", "workspace-write", "-"], // (1)
  timeoutMs: 20 * 60_000
});

export const confined = (checkout: string) =>
  new LocalSandbox({
    mode: "local",
    root: checkout,
    inheritEnv: false,
    secretEnv: ["OPENAI_API_KEY"], // (2)
    confineShell: "auto", // (3)
    extraWritablePaths: [join(homedir(), ".codex")] // (4)
  });

export async function main(checkout: string, task = "Add a test for formatPrice.") {
  const store = new FileSubagentSessionStore(join(checkout, ".omega", "coder-sessions.json"));
  const supervisor = new SubagentSupervisor({ store });
  try {
    const session = await supervisor.start({ task, profile: codex, sandbox: confined(checkout) });
    const done = await supervisor.wait(session.id);
    console.log(`${done.status}: ${done.result?.stdout.trim().split("\n").at(-1) ?? ""}`);
    return done;
  } finally {
    supervisor.dispose();
  }
}

if (process.argv[1] === import.meta.filename) {
  const [checkout, task] = process.argv.slice(2);
  if (checkout === undefined) throw new Error("usage: real-coding-cli.ts <checkout> [task]");
  await main(checkout, task);
}
