// The command behind "Check that it works" on "Check a deployment": run check-deployment.sh three
// times against a stand-in health endpoint, and print what it prints, its exit code and the
// evidence file it writes. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startHealthEndpoint } from "../support/local-servers.ts";
import { scratchProject } from "../support/omega-cli.ts";

export const SCRIPT = fileURLToPath(new URL("./check-deployment.sh", import.meta.url));

interface Finding {
  readonly severity: string;
  readonly kind: string;
  readonly summary: string;
}
export interface Evidence {
  readonly target: { readonly status: string };
  readonly health: { readonly status: string; readonly statusCode?: number };
  readonly adapterReadiness: { readonly status: string; readonly findings: readonly Finding[] };
}

export interface CheckRun {
  readonly label: string;
  readonly exit: number | null;
  readonly stdout: string;
  readonly evidence: Evidence;
}

/** The three situations the page shows: healthy, a missing credential, and a failing endpoint. */
export const CASES = [
  { label: "deployed and healthy", status: 200, key: true },
  { label: "OPENAI_API_KEY not set", status: 200, key: false },
  { label: "endpoint answers 503", status: 503, key: true }
] as const;

export async function main(): Promise<{ lines: string[]; runs: CheckRun[] }> {
  const endpoint = await startHealthEndpoint();
  const project = scratchProject(null, "omega-check-deployment-");
  const lines: string[] = [];
  const runs: CheckRun[] = [];
  try {
    for (const item of CASES) {
      endpoint.state.status = item.status;
      endpoint.state.body = { status: item.status === 200 ? "ok" : "degraded" };
      const run = await project.bash(SCRIPT, [], {
        HEALTH_URL: endpoint.healthUrl,
        ROLLBACK_TO: "rel_previous",
        ...(item.key ? { OPENAI_API_KEY: "set-by-the-ci-secret-store" } : {})
      });
      const evidence = JSON.parse(readFileSync(join(project.dir, ".omega/gate/deployment.json"), "utf8")) as Evidence;
      runs.push({ label: item.label, exit: run.exit, stdout: run.stdout, evidence });
      lines.push(`${item.label}: ${run.stdout.trim()} (exit ${run.exit})`);
      const { target, health, adapterReadiness } = evidence;
      lines.push(`  evidence: target ${target.status}, health ${health.status}, adapter ${adapterReadiness.status}`);
      for (const finding of adapterReadiness.findings) {
        lines.push(`  ${finding.severity} ${finding.kind}: ${finding.summary}`);
      }
    }
  } finally {
    project.remove();
    await endpoint.close();
  }
  for (const line of lines) console.log(line);
  return { lines, runs };
}

if (process.argv[1] === import.meta.filename) await main();
