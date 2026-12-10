// The output block under the context-pack example: runs context-pack.ts (no model, no network) and
// prints what it prints, then the rendered block. Record and pack ids are random, so they print as <id>.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./context-pack.ts";

export async function main(): Promise<void> {
  const { text } = await example();
  console.log("");
  console.log(
    text
      .replace(/ctxv_[0-9a-f]+/g, "ctxv_<id>")
      .replace(/mem:mem_[0-9a-f-]+/g, "mem:<id>")
      .replace(/written=\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "written=<time>")
  );
}

if (process.argv[1] === import.meta.filename) await main();
