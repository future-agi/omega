// The command behind the output block of the dispatch example: it builds the scorecard history of
// the nightly example (scripted models, no key), then dispatches its alerts from a new empty
// directory. The webhook's endpoint is a local stand-in that accepts every post; nothing leaves the
// machine. The directories are removed afterwards.
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/release/dispatch-output.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./dispatch.ts";
import { main as nightly } from "./nightly-output.ts";

import { markTestFetch } from "@omega/core/testing";
export async function main() {
  const quiet = console.log;
  console.log = () => {};
  const night = await nightly(true);
  console.log = quiet;
  const dir = mkdtempSync(join(tmpdir(), "dispatch-"));
  const posts: { url: string; body: unknown }[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    posts.push({ url: String(input), body: JSON.parse(String(init?.body ?? "null")) });
    return new Response("accepted", { status: 202 });
  }) as typeof fetch);
  try {
    const result = await example(night.result.history, dir);
    return { ...result, posts, dir };
  } finally {
    globalThis.fetch = previous;
    rmSync(night.dir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
