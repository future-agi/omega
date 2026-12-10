// The shell-line guard: before a LocalSandbox spawns `bash -lc <line>`, it checks every program the
// line starts against commandDenylist and every path it names against the protected paths.
// inspectCommand runs the same check without spawning anything.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

const LINES = [
  "echo done && rm notes.txt",
  "ls | xargs rm",
  "find . -name '*.log' -delete",
  "true | sudo ls",
  "cat .en?",
  "cat '.e''nv'",
  "cat $PWD/.env",
  "cd sub && cat ../.env",
  'eval "$CMD"',
  "grep -rn TODO src",
  `python3 -c "open('.e'+'nv')"`
];

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-guard-"));
  await writeFile(join(root, ".env"), "TOKEN=example\n");
  await mkdir(join(root, "sub"));
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    commandDenylist: ["rm", "sudo"], // (1)
    antiLeak: { forbiddenPaths: [".env"] } // (2)
  });
  const verdicts: string[] = [];
  try {
    for (const line of LINES) {
      const command = { command: "bash", args: ["-lc", line] };
      const inspection = await sandbox.inspectCommand(command); // (3)
      const asks = [...new Set(inspection.unresolved.map((item) => item.factor))];
      const verdict = inspection.refusal !== undefined
        ? `refused: ${inspection.refusal}`
        : asks.length > 0 ? `runs, a gate must ask: ${asks.join(", ")}` : "runs";
      verdicts.push(`${line.padEnd(30)} ${verdict}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const verdict of verdicts) console.log(verdict);
  return verdicts;
}

if (process.argv[1] === import.meta.filename) await main();
