import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";
import { usageWords } from "./help-public.js";

// The built-CLI half of help-family-filter.test.ts and help-family-filter-part2.test.ts: its checks are split between
// the two files so they run side by side.

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "dist", "index.js");
const docsRoot = path.resolve(here, "..", "..", "..", "docs", "public-docs");
const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-public-options-"));
/** Removes the scratch folder the built CLI runs in after the calling test file. */
export function useScratch(): void {
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
}

const run = (args: readonly string[]): Promise<{ status: number | null; stdout: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: scratch,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: scratch,
        NO_COLOR: "1",
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_OFFLINE: "1",
        NODE_NO_WARNINGS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("close", (status) => resolve({ status, stdout }));
  });

async function inBatches<T, R>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += size)
    results.push(...(await Promise.all(items.slice(start, start + size).map(work))));
  return results;
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? markdownFiles(full) : name.endsWith(".md") ? [full] : [];
  });
}

/** Each line of a page with the family it belongs to: the page's own, or in `help`/`help --all` the last usage line's. */
function linesWithFamily(page: string, text: string): Array<[string | undefined, string]> {
  const own = page.startsWith("help") ? undefined : page.split(" ")[0];
  let family = own;
  return text.split("\n").map((line) => {
    if (own === undefined)
      family = usageWords(line)?.family ?? (/^\s{4,}\S/u.test(line) ? family : undefined);
    return [family, line];
  });
}

/**
 * Families `omega help --all` lists since the unlisted `--internal` view was retired. Their pages show input options the
 * option registry (help-option-sources-data.ts) has not classified yet, so the "registry knows every input option"
 * check skips them. The list may only shrink: classify a family's options, then remove it here.
 */
const AWAITING_OPTION_CLASSIFICATION = [
  "account",
  "agent-mailbox",
  "attribute",
  "bench",
  "blueprint",
  "code-worker",
  "delegated-work",
  "experiment",
  "first-run",
  "gaia",
  "learn",
  "living-agents",
  "orchestrate",
  "os",
  "personal",
  "portable",
  "prototype",
  "realtime",
  "runtime-session",
  "speech-provider",
  "worker-runtime",
  "workers",
];

export {
  AWAITING_OPTION_CLASSIFICATION,
  bin,
  docsRoot,
  inBatches,
  linesWithFamily,
  markdownFiles,
  run,
};
