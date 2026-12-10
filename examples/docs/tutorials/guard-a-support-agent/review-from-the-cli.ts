// The script behind the command-line review block of "Guard a support agent", step 6. In a new
// temporary directory it runs the page's three commands: `checkpoint.ts queue` (here, in this
// process, against the same recorded replies), then the real `omega permissions list` and `approve`
// in child processes. It prints each command as the page shows it and what the command printed.
// Ids are random, so they print as <request-id>, <run-id> and chat-<id>. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { queue } from "./checkpoint.ts";

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));
const STORE = ".omega/refund-permissions.json";
const QUEUE = "node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/guard-a-support-agent/checkpoint.ts queue";
const APPROVE = ["--reviewer", "maria", "--reason", "The arm came back scratched: we refund half.", "--arguments", '{"orderId":"A-1043","amount":60}'];

/** Ids are random: requests, runs and conversations print as placeholders. */
export const masked = (text: string) =>
  text
    .replace(/perm_req_[0-9a-f-]+/g, "<request-id>")
    .replace(/run_[0-9a-f-]+/g, "<run-id>")
    .replace(/chat-[0-9a-f-]{36}/g, "chat-<id>");

/** Run the built `omega` CLI in `cwd`, with its own HOME, no API-key variables and no OMEGA_ ones but the store key. */
export function omega(args: readonly string[], cwd: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(?:OMEGA_(?!STORE_KEY$)|.*_API_KEY$)/.test(key)) env[key] = value;
  }
  Object.assign(env, { HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
}

const quote = (arg: string) => (/^[\w./:@=-]+$/.test(arg) ? arg : arg.includes('"') ? `'${arg}'` : `"${arg}"`);

export async function main(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "guard-a-support-agent-cli-"));
  const home = process.cwd();
  const lines: string[] = [];
  const log = console.log;
  try {
    lines.push(`$ ${QUEUE}`);
    process.chdir(dir);
    console.log = (...args: unknown[]) => lines.push(masked(args.map(String).join(" ")));
    try {
      await queue();
    } finally {
      console.log = log;
      process.chdir(home);
    }
    const list = omega(["permissions", "list", "--permission-store", STORE], dir);
    lines.push(`$ omega permissions list --permission-store ${STORE}`, ...masked(list.stdout).trimEnd().split("\n"));
    if (list.status !== 0) lines.push(`(exit ${list.status})`);
    const id = /perm_req_[0-9a-f-]+/.exec(list.stdout)?.[0] ?? "<none>";
    const approve = omega(["permissions", "approve", id, "--permission-store", STORE, ...APPROVE], dir);
    lines.push(`$ omega permissions approve <request-id> --permission-store ${STORE} ${APPROVE.map(quote).join(" ")}`);
    lines.push(...masked(approve.stdout).trimEnd().split("\n"));
    if (approve.status !== 0) lines.push(`(exit ${approve.status})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
