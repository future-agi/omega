// The command behind "Check that it works" on "Benchmark your agent": bench.ts against recorded
// OpenAI replies, run in a scratch directory so its `.omega/bench` reports land there, not in the
// checkout. It prints what bench.ts prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay } from "@omega/core/testing";
import { main as bench } from "./bench.ts";
import { SMOKE_REPLIES } from "./replies.ts";

/** Run `task` with `dir` as the working directory, then go back. */
export async function inDirectory<T>(dir: string, task: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await task();
  } finally {
    process.chdir(previous);
  }
}

export async function main(keep?: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "omega-howto-bench-"));
  try {
    const replay = await inDirectory(dir, () => withReplay({ exchanges: SMOKE_REPLIES }, () => bench()));
    await keep?.(dir);
    return replay;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
