// The command behind "Check that it works" on "Test without an API key": run the page's test file
// with Node's test runner, as a reader does from its directory, and print each test's verdict and the
// totals without the timings, which change from run to run. The child also loads the docs network
// guard, so a test that reached a vendor would fail here. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const DIR = fileURLToPath(new URL(".", import.meta.url));
export const TEST_FILE = fileURLToPath(new URL("./refund-desk.test.ts", import.meta.url));
const GUARD = new URL("../../../../_shared/preload.ts", import.meta.url).href;
const TSX = import.meta.resolve("tsx");

export interface TestRun {
  readonly exit: number | null;
  readonly lines: string[];
}

/** Run `refund-desk.test.ts` in `dir` (this directory, or a changed copy of it). */
export function runTests(dir = DIR): Promise<TestRun> {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.NODE_TEST_CONTEXT; // set inside a node --test child; the run must report to us, not to it
  for (const key of Object.keys(env)) if (/_API_KEY$/.test(key)) delete env[key];
  const args = ["--import", TSX, "--import", GUARD, "--test", "--test-reporter=tap", "refund-desk.test.ts"];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: dir, env });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.on("error", reject);
    child.on("close", (exit) => {
      const lines = out
        .split("\n")
        .filter((line) => /^(not )?ok \d+ - /.test(line) || /^# (tests|pass|fail) \d+$/.test(line));
      resolve({ exit, lines });
    });
  });
}

export async function main(): Promise<TestRun> {
  const run = await runTests();
  for (const line of [...run.lines, `(exit ${run.exit})`]) console.log(line);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
