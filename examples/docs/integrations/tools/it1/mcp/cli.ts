// The script behind the MCP page's `omega mcp` output block: it runs the checkout's built CLI in a
// fresh home directory, from the repository root, and prints each command and what it printed.
// The page's `"$PWD/..."` argument is passed as the shell would expand it, the checkout's absolute
// path, and the checkout's path in the output is printed back as `$PWD`. The probe's latency is
// printed as `NNms`, the one part of the output that changes between runs.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const DROPPED = /^(?:OMEGA_(?!STORE_KEY$)|GOOGLE_APPLICATION_CREDENTIALS$|.*_API_KEY$)/;
const SERVER = "examples/cookbook/16-mcp-notes-agent/notes-server.mjs";

export const COMMANDS: readonly (readonly string[])[] = [
  ["mcp", "add", "notes", "node", `"$PWD/${SERVER}"`],
  ["mcp", "test", "notes"],
  ["mcp", "disable", "notes"],
  ["mcp", "remove", "notes"]
];

function cliEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !DROPPED.test(key)) env[key] = value;
  }
  return Object.assign(env, { HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
}

function omega(args: readonly string[], cwd: string, env: Record<string, string>) {
  const expanded = args.map((arg) => arg.replace(/^"\$PWD\/(.*)"$/, (_match, rest: string) => join(REPO, rest)));
  return spawnSync(process.execPath, [CLI, ...expanded], { cwd, env, encoding: "utf8", timeout: 60_000 });
}

export async function main(): Promise<string[]> {
  const home = mkdtempSync(join(tmpdir(), "omega-mcp-cli-"));
  const env = cliEnv(home);
  const lines: string[] = [];
  try {
    for (const args of COMMANDS) {
      const run = omega(args, REPO, env);
      lines.push(`$ omega ${args.join(" ")}`);
      lines.push(...run.stdout.replaceAll(REPO, "$PWD/").replace(/\(\d+ms\)/g, "(NNms)").trimEnd().split("\n"));
      if (run.status !== 0) lines.push(`(exit ${run.status})`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return lines;
}

/**
 * Add the server from the checkout with an absolute or a relative script path, then probe it from
 * another directory, as `omega chat` started elsewhere would start it.
 */
export async function probeFrom(path: "absolute" | "relative"): Promise<{ added: string; probe: string }> {
  const home = mkdtempSync(join(tmpdir(), "omega-mcp-cli-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "omega-mcp-cli-elsewhere-"));
  const env = cliEnv(home);
  try {
    const script = path === "absolute" ? `"$PWD/${SERVER}"` : SERVER;
    const added = omega(["mcp", "add", "notes", "node", script], REPO, env);
    const probe = omega(["mcp", "test", "notes"], elsewhere, env);
    return { added: added.stdout, probe: probe.stdout + probe.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
