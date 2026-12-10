/**
 * `omega-memory-extraction-eval` — score the extraction lane on its OWN axis.
 *
 * The retrieval harness (`memory-eval-cli.ts`) cannot see extraction: a change that mints the right
 * entities and a change that mints twice as many, half of them junk, both land as a few ranking
 * positions on `recall_all@10`, in either direction, for reasons unrelated to extraction. This CLI is
 * the instrument that separates them. It runs a deterministic pass and, when asked, the full staged
 * cascade over the same held-out gold, so the cost of each stage is visible rather than asserted.
 *
 * Usage:
 *   tsx packages/bench/src/memory-extraction-eval-cli.ts [--cascade] [--out <dir>]
 *
 *   --cascade   ALSO score the staged cascade (S1 candidates → S2 typing/resolution → S3 relations)
 *               with no model stage attached, which is how it runs offline.
 *   --out <dir> write report.md and report.json here.
 *
 * There is no model in this run and no network call. The deterministic path is the path that ships by
 * default, so it is the path a published number must describe.
 */

import { hardenOmegaEntryPoint } from "@omega/core";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  EXTRACTION_SYSTEMS,
  renderExtractionReport,
  scoreExtraction,
  type ExtractionEvalReport
} from "@omega/core/harness-os-memory-eval";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const outIndex = argv.indexOf("--out");
  const out = outIndex === -1 ? undefined : argv[outIndex + 1];

  const reports: ExtractionEvalReport[] = [];
  const surface = EXTRACTION_SYSTEMS.surface;
  reports.push(await scoreExtraction(surface.extract, { extractorId: surface.id }));

  if (argv.includes("--cascade")) {
    const cascade = EXTRACTION_SYSTEMS.cascade;
    reports.push(await scoreExtraction(cascade.extract, { extractorId: cascade.id }));
  }

  const markdown = reports.map((report) => renderExtractionReport(report)).join("\n\n---\n\n");
  process.stdout.write(`${markdown}\n`);

  if (out !== undefined) {
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, "report.md"), `${markdown}\n`, "utf8");
    await writeFile(path.join(out, "report.json"), `${JSON.stringify(reports, null, 2)}\n`, "utf8");
    process.stdout.write(`\n[extraction-eval] wrote ${path.join(out, "report.md")}\n`);
  }
}

// Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
hardenOmegaEntryPoint({ entry: "omega-memory-extraction-eval" });
void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
