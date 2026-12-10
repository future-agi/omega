// The script behind the page's formatted-explanation block: runs format.ts and prints what it prints,
// with record ids and timestamps replaced by stable placeholders so CI can compare it.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./format.ts";

export async function main(): Promise<string[]> {
  const printed: string[] = [];
  const print = console.log;
  console.log = (text: unknown) => printed.push(...String(text).split("\n"));
  try {
    await example();
  } finally {
    console.log = print;
  }
  const ids = new Map<string, string>();
  return printed.map((line) =>
    line
      .replace(/mem_[0-9a-f]{8}-[0-9a-f-]{27}/g, (id) => {
        if (!ids.has(id)) ids.set(id, `mem_${ids.size + 1}`);
        return ids.get(id)!;
      })
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>")
  );
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
