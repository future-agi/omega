/**
 * The stability summary on the versioning page, kept in step with the committed API reports.
 *
 * `docs/public-docs/help/versioning.md` shows what `node scripts/version-policy/stability-summary.mjs
 * --totals` prints in an `output-of` block, and those counts come from `api-reports/`. A change that
 * regenerates the reports changes them, so `api-reports.mjs --update` rewrites that one block in the
 * same step and `api-reports.mjs --check` fails when the block and the reports disagree.
 *
 * The block is found, run and rewritten with scripts/check-doc-outputs.mjs's own functions, so this
 * agrees with docs:outputs on what the block is and what it must show. Only this block is run: the
 * page's other `output-of` blocks need a built CLI and are docs:outputs' business.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { collectBlocks, normalizeOutput, rewritePage, runCommand } from "../check-doc-outputs.mjs";
import { firstDifference, toLines } from "../check-public-docs.mjs";

export const VERSIONING_PAGE = "docs/public-docs/help/versioning.md";
export const SUMMARY_COMMAND_PREFIX = "node scripts/version-policy/stability-summary.mjs ";
/** Rewrites the reports and the block. */
export const SUMMARY_FIX = "node scripts/version-policy/api-reports.mjs --update";
/** Rewrites the block alone, from the committed reports (it also checks the page's other blocks). */
export const SUMMARY_FIX_PAGE = `node scripts/check-doc-outputs.mjs --fix --paths ${VERSIONING_PAGE}`;

/** The page's one stability summary block, run: { block, snapshot, printed, difference }. Throws when it cannot be run. */
async function runSummaryBlock(root) {
  const full = path.join(root, VERSIONING_PAGE);
  if (!existsSync(full)) throw new Error(`${VERSIONING_PAGE} is missing; it shows the stability summary of the API reports`);
  const snapshot = readFileSync(full, "utf8");
  const problems = [];
  const blocks = collectBlocks(root, VERSIONING_PAGE, snapshot, (line, code, message) => problems.push(`${VERSIONING_PAGE}:${line} ${code}: ${message}`));
  const summary = blocks.filter((block) => block.command.startsWith(SUMMARY_COMMAND_PREFIX));
  if (summary.length !== 1) {
    throw new Error(`${VERSIONING_PAGE} has ${summary.length} \`output-of: ${SUMMARY_COMMAND_PREFIX}...\` blocks; it must have one${problems.length ? `\n  ${problems.join("\n  ")}` : ""}`);
  }
  const [block] = summary;
  const run = await runCommand(root, block);
  if (run.timedOut || run.spawnError || run.overflow || run.code !== 0) {
    const why = run.timedOut ? `did not finish within ${block.timeoutSeconds} s` : run.spawnError ? `could not start: ${run.spawnError}` : run.overflow ? "printed too much" : `exited ${run.code ?? run.signal}`;
    throw new Error(`${VERSIONING_PAGE}:${block.line}: \`${block.command}\` ${why}${run.stderr.trim() ? `\n  ${run.stderr.trim().split("\n").slice(-5).join("\n  ")}` : ""}`);
  }
  const printed = normalizeOutput(toLines(run.stdout));
  return { block, snapshot, printed, difference: firstDifference(normalizeOutput(block.body), printed) };
}

/** Null when the block shows what its command prints from the committed reports; otherwise the problem, naming the fix. */
export async function checkVersioningSummary(root) {
  const { block, difference } = await runSummaryBlock(root);
  if (!difference) return null;
  const pageLine = block.fence.open + 2 + difference.index;
  return (
    `${VERSIONING_PAGE}:${pageLine}: the stability summary shows ${JSON.stringify(difference.found ?? "")} but \`${block.command}\` prints ` +
    `${JSON.stringify(difference.expected ?? "")} from the committed API reports. Run ${SUMMARY_FIX} (it rewrites the reports and this block), ` +
    `or ${SUMMARY_FIX_PAGE} to rewrite the block alone, and commit the page with the reports.`
  );
}

/** Rewrite the block from what its command prints now; returns { file, line, rewritten }. */
export async function updateVersioningSummary(root) {
  const { block, snapshot, printed, difference } = await runSummaryBlock(root);
  if (!difference) return { file: VERSIONING_PAGE, line: block.line, rewritten: false };
  if (rewritePage(root, VERSIONING_PAGE, snapshot, [{ fence: block.fence, printed }]) === 0) {
    throw new Error(`${VERSIONING_PAGE} changed while its stability summary ran; run ${SUMMARY_FIX} again`);
  }
  const again = await checkVersioningSummary(root);
  if (again) throw new Error(`the stability summary differs between two runs: ${again}`);
  return { file: VERSIONING_PAGE, line: block.line, rewritten: true };
}
