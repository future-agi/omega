// The script behind the page's output block: runs build-pack.ts and prints what it prints, with the
// random record ids and the pack's version hash replaced by stable placeholders so CI can compare it.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./build-pack.ts";

/** Replace each `mem_<uuid>` with `mem_1`, `mem_2`, … in order of appearance, and `ctxv_<hash>` with `ctxv_…`. */
export function stableIds(lines: readonly string[]): string[] {
  const seen = new Map<string, string>();
  return lines.map((line) =>
    line
      .replace(/mem_[0-9a-f]{8}-[0-9a-f-]{27}/g, (id) => {
        if (!seen.has(id)) seen.set(id, `mem_${seen.size + 1}`);
        return seen.get(id)!;
      })
      .replace(/ctxv_[0-9a-f]+/g, "ctxv_…")
      .replace(/written=\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "written=<time>")
  );
}

export async function main(): Promise<string[]> {
  const printed: string[] = [];
  const print = console.log;
  console.log = (text: unknown) => printed.push(...String(text).split("\n"));
  try {
    await example();
  } finally {
    console.log = print;
  }
  return stableIds(printed);
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
