/**
 * Evidence completeness: for a surface whose whole contract is "what is on the screen", a receipt
 * without a screen is a claim, not proof. The previous campaign could retrieve screen text for only
 * 104 of 156 execution rows. This counts the same thing for this run.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
const RUN_DIR = process.argv[2] ?? process.env.OMEGA_XSURFACE_RUN_DIR
  ?? resolve(REPO_ROOT, ".omega/bench/cross-surface/tui-run");
const rows = readFileSync(resolve(RUN_DIR, "ledger.jsonl"), "utf8")
  .split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l))
  .filter((r) => r.task_id !== undefined && r.runtime === "tui-pty-conversation/v1");

let withScreen = 0;
let withRawCapture = 0;
const missing = [];
for (const r of rows) {
  const p = r.evidencePath;
  let ok = false;
  if (p !== null && p !== undefined && existsSync(p)) {
    try {
      const e = JSON.parse(readFileSync(p, "utf8"));
      ok = typeof e.normalizedScreenTail === "string" && e.normalizedScreenTail.length > 0;
      if (existsSync(resolve(p, "..", "capture.raw"))) withRawCapture++;
    } catch { ok = false; }
  }
  if (ok) withScreen++; else missing.push(r.task_id);
}
console.log(JSON.stringify({
  tuiExecutionRows: rows.length,
  withRetrievableScreen: withScreen,
  withRawPtyCapture: withRawCapture,
  missingScreen: missing,
  priorCampaign: "104 of 156 rows had retrievable screen text (RELEASE-READINESS-200.md §1.6)",
}, null, 1));
