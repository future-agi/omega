/**
 * run-2: sample the TUI build under test while the campaign runs.
 *
 * `dist/index.js` alone is a WEAK fingerprint — the 19:44 rebuild by a sibling
 * hardening lane left it byte-identical because the edits landed in
 * `dist/chat/tui/*`. This samples a digest of the whole compiled TUI tree so a
 * row's `updated_at_ms` can be attributed to the build that was actually on disk
 * when it ran, instead of to a pin that stopped being true.
 */
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve, join } from "node:path";

const distTui = resolve(process.argv[2] ?? "../../../../packages/cli/dist/chat/tui");
const out = resolve(process.argv[3] ?? "../../../../.omega/bench/tui-release-200/run-2-build-samples.jsonl");
const intervalMs = Number(process.argv[4] ?? 30_000);

function treeDigest(dir) {
  const hash = createHash("sha256");
  const walk = (path) => {
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name);
      const info = statSync(child);
      if (info.isDirectory()) walk(child);
      else if (name.endsWith(".js")) hash.update(name).update(readFileSync(child));
    }
  };
  walk(dir);
  return hash.digest("hex");
}

let previous;
for (;;) {
  let sample;
  try {
    sample = { at: Date.now(), iso: new Date().toISOString(), tuiTreeSha256: treeDigest(distTui) };
  } catch (error) {
    sample = { at: Date.now(), iso: new Date().toISOString(), error: String(error instanceof Error ? error.message : error).slice(0, 200) };
  }
  if (sample.tuiTreeSha256 !== previous) {
    appendFileSync(out, `${JSON.stringify(sample)}\n`);
    if (previous !== undefined) console.log(`BUILD CHANGED ${sample.iso} ${sample.tuiTreeSha256 ?? sample.error}`);
    previous = sample.tuiTreeSha256;
  }
  await new Promise((done) => setTimeout(done, intervalMs));
}
