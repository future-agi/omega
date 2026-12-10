// The output block under "Grade against a reference the producer never sees" on the verification
// page: runs the research-answer example against its recorded replies (no key, no network), like
// research-answer-output.ts, and prints only its last two lines: the answer and the held-out grade.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as run } from "./research-answer-output.ts";

export async function main(): Promise<string[]> {
  const log = console.log;
  console.log = () => {};
  try {
    const { log: lines } = await run();
    return lines.slice(-2);
  } finally {
    console.log = log;
  }
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
