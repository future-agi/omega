// The output block under "Register from the CLI": runs the page's `omega provider` commands with the
// checkout's built CLI in a new empty home directory, with a placeholder key on standard input and
// no vendor variable. The account id is random, so it prints as acct_google_<id>; the long
// capabilities and catalog listings print their first lines. Needs `pnpm build` first.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));
const DROPPED = /^(?:OMEGA_(?!STORE_KEY$)|GOOGLE_|.*_API_KEY$)/;

function omega(home: string, args: readonly string[], input?: string): string[] {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !DROPPED.test(key)) env[key] = value;
  Object.assign(env, { HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: "utf8", timeout: 60_000, ...(input !== undefined ? { input } : {}) });
  if (run.status !== 0) throw new Error(`omega ${args.join(" ")} exited ${run.status}: ${run.stderr}`);
  return run.stdout.replace(/acct_google_[0-9a-f]+/g, "acct_google_<id>").trimEnd().split("\n");
}

export function main(): string[] {
  const home = mkdtempSync(join(tmpdir(), "omega-docs-provider-"));
  try {
    const lines = [
      "$ omega provider add google --key-stdin --label \"Gemini key\"",
      ...omega(home, ["provider", "add", "google", "--key-stdin", "--label", "Gemini key"], "placeholder-docs-example-key"),
      "$ omega provider list",
      ...omega(home, ["provider", "list"]),
      "$ omega provider check google/gemini-3.5-flash",
      ...omega(home, ["provider", "check", "google/gemini-3.5-flash"])
    ];
    const capabilities = omega(home, ["provider", "capabilities", "google/gemini-3.5-flash"]);
    lines.push("$ omega provider capabilities google/gemini-3.5-flash", ...capabilities.slice(0, 3), `… (${capabilities.length - 3} more lines)`);
    const catalog = omega(home, ["provider", "catalog", "google"]);
    lines.push("$ omega provider catalog google", ...catalog.slice(0, 2), `… (${catalog.length - 2} more lines)`);
    return lines;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) for (const line of main()) console.log(line);
