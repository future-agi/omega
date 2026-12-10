// The commands behind the reference page for `omega permissions`: a request queued by an agent run in its
// own process, then decided, listed and revoked with the built `omega` CLI. Two stores are used, one for
// the approve path and one for the reject path. Ids are random, so they print as <request-id> and
// <grant-id>. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/reference/cli/permissions/check.ts
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mask, runInNewProcess } from "../../../how-to/tools/ht1/keep-approvals-across-restarts-check.ts";
import { omega } from "../../../how-to/tools/ht1/omega-cli.ts";

/** One printed command: the line a reader types, what it printed (stdout, then stderr), and the exit code. */
function show(args: readonly string[], dir: string, home: string, ids: Record<string, string>): string[] {
  const run = omega(args, dir, home);
  let text = `${run.stdout}${run.stderr}`.trimEnd();
  for (const [id, label] of Object.entries(ids)) text = text.split(id).join(label);
  const shown = args.map((arg) => ids[arg] ?? (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ");
  return [`$ omega ${shown}`, mask(text), `exit ${run.status}`, ""];
}

function idOf(text: string, prefix: "perm_req_" | "perm_grant_"): string {
  return new RegExp(`${prefix}[\\w-]+`).exec(text)?.[0] ?? "missing";
}

export async function main(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-permissions-cli-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const lines: string[] = [];
  try {
    for (const name of ["approve", "reject"] as const) {
      const store = `.omega/${name}.json`;
      runInNewProcess(join(dir, store), 1);
      const request = idOf(omega(["permissions", "list", "--permission-store", store], dir, home).stdout, "perm_req_");
      const ids: Record<string, string> = { [request]: "<request-id>" };
      const s = ["--permission-store", store];
      if (name === "approve") {
        lines.push(...show(["permissions", "list", ...s], dir, home, ids));
        lines.push(...show(["permissions", "list", ...s, "--status", "expired", "--request-ttl-ms", "1"], dir, home, ids));
        lines.push(...show(["permissions", "list", ...s, "--status", "pending"], dir, home, ids));
        lines.push(...show(["permissions", "approve", request, ...s, "--reviewer", "ops-lead", "--reason", "Change window is open."], dir, home, ids));
        lines.push(...show(["permissions", "approve", request, ...s], dir, home, ids));
        const grants = omega(["permissions", "grants", ...s], dir, home).stdout;
        const grant = idOf(grants, "perm_grant_");
        ids[grant] = "<grant-id>";
        lines.push(...show(["permissions", "grants", ...s], dir, home, ids));
        lines.push(...show(["permissions", "revoke", grant, ...s, "--reason", "Window closed."], dir, home, ids));
        lines.push(...show(["permissions", "grants", ...s], dir, home, ids));
      } else {
        lines.push(...show(["permissions", "reject", request, ...s, "--reason", "Not during the freeze."], dir, home, ids));
        lines.push(...show(["permissions", "list", ...s, "--status", "rejected"], dir, home, ids));
        lines.push(...show(["permissions", "approve", "no-such-request", ...s], dir, home, ids));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
