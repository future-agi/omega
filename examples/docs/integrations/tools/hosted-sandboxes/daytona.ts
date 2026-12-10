// A Daytona machine as an Omega sandbox provider: make a workspace, run commands in it, delete the machine.
// Needs DAYTONA_API_KEY in the environment. Options are for tests and self-hosted Daytona.
import { createDaytonaSandboxProvider, type DaytonaOptions } from "@omega/sandbox-hosted-provider";

export async function main(options: DaytonaOptions = {}) {
  const provider = createDaytonaSandboxProvider(options); // (1)
  const lines: string[] = [];
  try {
    const workspace = await provider.createWorkspace({
      files: { "hello.py": "print('hello from', 'the sandbox')\n" } // (2)
    });
    const hello = await provider.exec(workspace, { command: "python3", args: ["hello.py"] }); // (3)
    lines.push(`python3 hello.py -> ${hello.stdout.trim()} (exit ${hello.exitCode})`);

    const failing = await provider.exec(workspace, { command: "sh", args: ["-c", "echo oops >&2; exit 3"] });
    lines.push(`failing command -> exit ${failing.exitCode}, stderr "${failing.stderr.trim()}"`); // (4)

    try {
      await provider.exec(workspace, { command: "ls", cwd: "../.." });
    } catch (error) {
      lines.push(`outside the workspace -> ${(error as { code: string }).code}`); // (5)
    }
  } finally {
    await provider.close(); // (6)
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
