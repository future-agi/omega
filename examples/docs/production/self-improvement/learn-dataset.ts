// The commands behind the dataset output block: curate the fixture weak-task dataset into a
// training cohort, then export it as prompt-completion JSONL with a held-out split. Runs the built
// CLI in a new empty directory, so the file names it prints are relative:
//   node --import tsx examples/docs/production/self-improvement/learn-dataset.ts
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { omega } from "./cli.ts";

export const DATASET = new URL("./dataset/weak-tasks.json", import.meta.url);

export const COMMANDS: readonly (readonly string[])[] = [
  ["learn", "cohort", "--dataset", "weak-tasks.json"],
  ["learn", "export", "--dataset", "weak-tasks.json", "--format", "prompt-completion",
    "--out", "train.jsonl", "--holdout-out", "holdout.jsonl"]
];

export async function main(keep = false) {
  const dir = mkdtempSync(join(tmpdir(), "omega-learn-dataset-"));
  copyFileSync(DATASET, join(dir, "weak-tasks.json"));
  const runs = COMMANDS.map((args) => omega(args, dir));
  for (const [index, run] of runs.entries()) {
    process.stdout.write(`$ omega ${COMMANDS[index]!.join(" ")}\n${run.stdout}`);
  }
  const lines = (file: string) => readFileSync(join(dir, file), "utf8").trim().split("\n");
  const files = { train: lines("train.jsonl"), holdout: lines("holdout.jsonl") };
  if (!keep) rmSync(dir, { recursive: true, force: true });
  return { dir, runs, files };
}

if (process.argv[1] === import.meta.filename) await main();
