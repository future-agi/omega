// The command behind "Check that it works" on the how-to "Keep approvals across restarts". In a
// temporary directory it runs the agent in one process, lists and approves the queued request with
// the built `omega` CLI, lists the grant, then runs the agent again in a second process. Ids are
// random, so they print as <request-id>, <grant-id>, <run-id> and <session-id>. From the repository
// root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/keep-approvals-across-restarts-check.ts
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv, omega } from "./omega-cli.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const RUN = fileURLToPath(new URL("./keep-approvals-across-restarts-run.ts", import.meta.url));

/** Replace the random parts of an id-bearing line. */
export function mask(text: string): string {
  return text
    .replace(/perm_req_[\w-]+/g, "<request-id>")
    .replace(/perm_grant_[\w-]+/g, "<grant-id>")
    .replace(/run=\S+/g, "run=<run-id>")
    .replace(/session=\S+/g, "session=<session-id>")
    .trimEnd();
}

/** Run the agent once, in a new Node process. */
export function runInNewProcess(store: string, run: 1 | 2) {
  const argv = ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", RUN, store, String(run)];
  const child = spawnSync(process.execPath, argv, { cwd: REPO, env: cleanEnv(), encoding: "utf8", timeout: 60_000 });
  if (child.status !== 0) throw new Error(`run ${run} failed: ${child.stderr}`);
  return child.stdout;
}

export async function main(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-ht1-approvals-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const store = join(dir, ".omega", "tool-permissions.json");
  const lines: string[] = [];
  const say = (label: string, output: string) => lines.push(label, mask(output));
  try {
    say("run 1, in a new process:", runInNewProcess(store, 1));
    const listed = omega(["permissions", "list", "--status", "pending"], dir, home);
    say("$ omega permissions list --status pending", listed.stdout);
    const id = /perm_req_[\w-]+/.exec(listed.stdout)?.[0] ?? "missing";
    const approve = ["permissions", "approve", id, "--reviewer", "ops-lead", "--reason", "Change window is open."];
    const approved = omega(approve, dir, home).stdout;
    say('$ omega permissions approve <request-id> --reviewer ops-lead --reason "Change window is open."', approved);
    say("$ omega permissions grants", omega(["permissions", "grants"], dir, home).stdout);
    say("run 2, in another new process:", runInNewProcess(store, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
