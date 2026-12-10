// SandboxPolicy.commandAllowlist and commandDenylist: programs matched by full path or base name,
// with `*` as a wildcard. The denylist is checked first.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, type SandboxRunCommand } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-lists-"));
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    commandAllowlist: ["node", "git", "rm"], // (1)
    commandDenylist: ["rm", "mkfs*"] // (2)
  });
  const commands: SandboxRunCommand[] = [
    { command: "node", args: ["--version"] },
    { command: "/usr/bin/git", args: ["status"] },
    { command: "bash", args: ["-lc", "node --version"] },
    { command: "/bin/rm", args: ["notes.txt"] },
    { command: "mkfs.ext4", args: ["/dev/sdb"] }
  ];
  const lines: string[] = [];
  try {
    for (const command of commands) {
      const { refusal } = await sandbox.inspectCommand(command);
      const shown = [command.command, ...(command.args ?? [])].join(" ");
      lines.push(`${shown.padEnd(24)} ${refusal ?? "allowed"}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
