// The command behind the output block of the two-processes example: it runs the teach phase and
// then the recall phase as two separate node processes on one new directory, and prints what each
// printed (the JSON line each process adds for the test is left out). The directory is removed.
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/mind/two-processes-output.ts
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROCESS = "examples/docs/gaps/gap-learn/mind/mind-process.ts";

export function runPhase(phase: "teach" | "recall", dir: string) {
  const args = ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", PROCESS, phase, dir];
  const child = spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  if (child.status !== 0) throw new Error(`${phase} exited ${child.status}: ${child.stderr}`);
  const out = child.stdout.trim().split("\n");
  return { pid: child.pid, lines: out.filter((line) => !line.startsWith("{")), json: JSON.parse(out.at(-1)!) };
}

export async function main(keep = false) {
  const dir = mkdtempSync(join(tmpdir(), "mind-"));
  try {
    const teach = runPhase("teach", dir);
    const recall = runPhase("recall", dir);
    for (const line of [...teach.lines, ...recall.lines]) console.log(line);
    return { dir, teach, recall };
  } finally {
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
