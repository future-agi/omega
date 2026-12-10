/**
 * Plain wording and row references for `/scripts list` and `/scripts inspect`.
 *
 * A list row carries its row number, so `/scripts inspect <row number>` opens that row and `/scripts inspect last`
 * opens the newest run without retyping a run id. Rows follow the list order: the session's live runs in start order,
 * then the journals on disk, newest first. `last` is the newest live run when one is running, else the first journal
 * row. A run id resolves only through ORCHESTRATION_SCRIPT_RUN_ID_PATTERN; `/scripts cancel` takes run ids only.
 */
import { ownField, regExpTest } from "../own-fields.js";
import type { OrchestrationRunApprover } from "./orchestration-script-journal.js";
import type { OrchestrationRunRegistry } from "./orchestration-script-registry.js";

/** `last`, or a row number from 1 to 999999. */
const ROW_REF_PATTERN = /^(?:last|[1-9][0-9]{0,5})$/iu;

export const isOrchestrationScriptRowRef = (token: string): boolean => regExpTest(ROW_REF_PATTERN, token);

/** The list's last line: how to open a listed run. */
export const ORCHESTRATION_SCRIPTS_LIST_HINT =
  "Open a run with /scripts inspect <row number>, /scripts inspect last (the newest run), or /scripts inspect <runId>.";

/** Added after the bad run id text of `/scripts inspect`. */
export const ORCHESTRATION_SCRIPTS_INSPECT_REF_HINT = " Use a row number from /scripts list, or last for the newest run.";

/** Who approved an attempt, in plain words, with the journal's value in parentheses. */
export function orchestrationApproverText(approver: OrchestrationRunApprover): string {
  return approver === "operator" ? "approved by you (operator)" : "approved automatically in full-access mode (auto)";
}

/**
 * The lane counts of a list row. A run that started no lane says "0 lanes", so a done run does not read "0 done";
 * otherwise the counts are labelled as lanes.
 */
export function orchestrationLaneCountsText(
  counts: { readonly done: number; readonly failed: number; readonly cancelled: number },
  steps: readonly { readonly status: string }[]
): string {
  if (!steps.some((step) => step.status !== "deferred")) return "0 lanes";
  return `lanes: ${counts.done} done · ${counts.failed} failed${counts.cancelled > 0 ? ` · ${counts.cancelled} cancelled` : ""}`;
}

/** Prefixes a list row with its row number. */
export const numberedOrchestrationRow = (row: number, text: string): string => `${row}. ${text}`;

type RowFailure = { readonly ok: false; readonly json: boolean; readonly reason: "unknown-row"; readonly error: string };

/**
 * Turns `/scripts inspect last` or `/scripts inspect <row number>` into the run id of that row; every other parse
 * result passes through. A row past the end of the list fails with reason `unknown-row`.
 */
export async function resolveOrchestrationScriptRowRef<P extends { readonly ok: boolean; readonly json: boolean }>(
  parsed: P,
  registry: OrchestrationRunRegistry | undefined,
  listDisk: () => Promise<readonly { readonly runId: string }[]>
): Promise<P | RowFailure> {
  if (!parsed.ok || ownField(parsed, "action") !== "inspect") return parsed;
  const ref = ownField(parsed, "runId");
  if (typeof ref !== "string" || !isOrchestrationScriptRowRef(ref)) return parsed;
  const liveIds = (registry?.list() ?? []).map((run) => run.runId);
  const live = new Set(liveIds);
  const rows = [...liveIds, ...(await listDisk()).map((run) => run.runId).filter((runId) => !live.has(runId))];
  const isLast = ref.toLowerCase() === "last";
  const runId = isLast ? (liveIds.length > 0 ? liveIds[liveIds.length - 1] : rows[0]) : rows[Number(ref) - 1];
  if (runId !== undefined) return { ...parsed, runId };
  const error = rows.length === 0
    ? "No orchestration script runs in this workspace, so there is no run to open."
    : `/scripts list has ${rows.length} ${rows.length === 1 ? "row" : "rows"}, so there is no row ${ref}. Run /scripts list to see the row numbers.`;
  return { ok: false, json: parsed.json, reason: "unknown-row", error };
}
