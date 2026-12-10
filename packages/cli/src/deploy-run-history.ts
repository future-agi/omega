// `omega deploy run-history`: a deployment's indexed runs from its control plane (listWorkspaceDeploymentRuns, GET
// /workspace/deployments/{id}/runs), read with the workspace bearer like `omega deploy events`. Newest first by when each
// run ended; only runs that ended and reported to the control plane are indexed, up to the newest 10000 per deployment.
// One GET per page after the name lookup, never retried; the opaque cursor is sent exactly as given. --all follows
// nextCursor up to 50 pages (10000 runs at 200 per page) and prints once every page has arrived.
//
// Not `omega deploy runs` (deploy-data.ts), which reads the deployment's own runtime with its saved access token.
import { DEPLOYMENT_RUNS_CURSOR_MAX, DEPLOYMENT_RUNS_PAGE_MAX, localDockerRunHistory, type DeploymentRunRecord, type DeploymentRuns } from "@omega/agent-server";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { cutForDisplay, cutShaped, DATE_SHAPE } from "./display-cut.js";
import { ownField, regExpTest } from "./own-fields.js";

/** A mistake in how omega deploy run-history was called: it exits 2, before any request. */
export class DeployRunHistoryUsageError extends Error {}

/** The most pages --all reads in one invocation, and the most runs (the control plane keeps 10000). */
export const RUN_HISTORY_PAGE_CAP = 50;
export const RUN_HISTORY_RUN_CAP = 10000;

/** --limit's value for run-history: runs per page, a whole number from 1 to 200 (validated while parsing). */
export function runHistoryLimit(value: string): number {
  const number = regExpTest(/^[0-9]+$/, value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < 1 || number > DEPLOYMENT_RUNS_PAGE_MAX) {
    throw new DeployRunHistoryUsageError(`--limit must be a whole number from 1 to ${DEPLOYMENT_RUNS_PAGE_MAX} for omega deploy run-history.`);
  }
  return number;
}

/** --cursor's value: a previous page's nextCursor, 1 to 512 characters, kept exactly as given (validated while parsing). */
export function runHistoryCursor(value: string): string {
  if (value.length === 0 || [...value].length > DEPLOYMENT_RUNS_CURSOR_MAX) {
    throw new DeployRunHistoryUsageError(`--cursor must be the cursor a previous page printed: 1 to ${DEPLOYMENT_RUNS_CURSOR_MAX} characters.`);
  }
  return value;
}

/** What the run-history flags write: own data on the parsed arguments, as the other management flags do. */
interface RunHistoryDraft { readonly action: string }

interface RunHistoryFlag {
  readonly names: readonly string[];
  readonly value?: string;
  readonly help: string;
  apply(draft: RunHistoryDraft, value: string): void;
}

/** Run-history shares --limit with events. DEPLOY_FLAGS can be built during a cyclic import, so only read the caps when rendering help. */
export function runHistoryFlags(): RunHistoryFlag[] {
  const only = (draft: RunHistoryDraft, flag: string) => {
    if (draft.action !== "run-history") throw new DeployRunHistoryUsageError(`${flag} is for omega deploy run-history.`);
  };
  return [
    { names: ["--cursor"], value: "<cursor>", help: "run-history: start at this page: the cursor a previous page printed after More runs (1 to 512 characters, sent as given; write --cursor=<value> when it starts with --)", apply: (d, v) => { only(d, "--cursor"); Object.defineProperty(d, "cursor", { value: runHistoryCursor(v), enumerable: true, configurable: true }); } },
    { names: ["--all"], get help(): string { return `run-history: follow the next-page cursors and print every page, stopping after ${RUN_HISTORY_PAGE_CAP} pages or ${RUN_HISTORY_RUN_CAP} runs (200 runs per page unless --limit)`; }, apply: (d) => { only(d, "--all"); Object.defineProperty(d, "all", { value: true, enumerable: true, configurable: true }); } }
  ];
}

/** `omega deploy run-history` in omega deploy --help: its synopsis (managementUsage("run-history")) and what it prints. */
export function deployRunHistoryHelp(usage: string): string[] {
  return [
    `  ${usage}`,
    "                     the deployment's run history from its control plane, newest first by when each run ended: when it",
    "                     ended and was created (UTC), status (succeeded, failed, cancelled or interrupted), replica, run id and thread.",
    "                     Only runs that ended and reported to the control plane are indexed, up to the newest 10000; a run still",
    "                     in progress is not listed, and no run input or output is. A control plane with run events off keeps no index (409).",
    "                     One page per request: --limit 1 to 200 (default 50). More runs: --cursor <cursor> names the next page;",
    "                     a cursor is not a snapshot, so runs that end later appear on a fresh first page. --all follows the cursors",
    `                     (200 per page unless --limit) and stops after ${RUN_HISTORY_PAGE_CAP} pages or ${RUN_HISTORY_RUN_CAP} runs. --json prints {deployment, ...page}: the masked page (schemaVersion, runs, nextCursor) beside the deployment (--all: {deployment, pages}).`,
    "                     To read the deployment's own runtime instead, with its saved access token, use omega deploy runs."
  ];
}

export async function deployRunHistoryCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const name = managementName(parsed); if (parsed.target === "local-docker") return localRunHistoryCommand(parsed, io, output);
  const limit = ownField(parsed, "limit");
  const all = ownField(parsed, "all") === true;
  // --all asks for full pages unless --limit says otherwise, so the page cap covers the 10000 runs the control plane keeps.
  const pageSize = limit ?? (all ? DEPLOYMENT_RUNS_PAGE_MAX : undefined);
  const session = openManagementSession(parsed, io, output, connect);
  const pages: DeploymentRuns[] = [];
  let capped = false, deployment: { id: string; name: string } = { id: "", name };
  try {
    const found = await session.find(name), target = found.id;
    deployment = { id: found.id, name: found.name };
    const read = session.client.runs?.bind(session.client);
    if (read === undefined) throw new Error("This deployment client does not support run history.");
    let cursor = ownField(parsed, "cursor"), count = 0;
    for (;;) {
      const page = await read(target, { ...(pageSize === undefined ? {} : { limit: pageSize }), ...(cursor === undefined ? {} : { cursor }) });
      pages.push(page);
      count += page.runs.length;
      if (!all || page.nextCursor === null) break;
      if (pages.length >= RUN_HISTORY_PAGE_CAP || count >= RUN_HISTORY_RUN_CAP) { capped = true; break; }
      cursor = page.nextCursor;
    }
  } catch (error) {
    throw managementFailure(error, parsed);
  }
  session.emit(all ? { deployment, pages } : { deployment, ...pages[0] }, runLines(name, pages, all, capped));
  return 0;
}

const TIME = 16, STATUS = 11, REPLICA = 7, RUN_ID = 36, THREAD = 36;

function runLines(name: string, pages: readonly DeploymentRuns[], all: boolean, capped: boolean): string[] {
  const runs = pages.flatMap((page) => page.runs);
  const total = runs.length;
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const lines = [all ? `${name}: ${plural(total, "run")} from ${plural(pages.length, "page")}, newest first.` : `${name}: ${plural(total, "run")}, newest first.`];
  if (total === 0) lines.push("No indexed runs: only runs that ended and reported to the control plane are listed.");
  else {
    lines.push(row("ended (UTC)", "created (UTC)", "status", "replica", "run id", "thread"));
    for (const item of runs) lines.push(runRow(item));
  }
  const next = pages.at(-1)?.nextCursor ?? null;
  if (capped) lines.push(`Stopped after ${plural(pages.length, "page")}, the most --all reads at once.`);
  // The cursor is printed whole: it is opaque, and a cut one could never be sent back.
  if (next !== null) lines.push(`More runs: --cursor ${next}`);
  return lines;
}

function runRow(item: DeploymentRunRecord): string {
  return row(utc(item.updatedAt), utc(item.createdAt), item.status, String(item.replica), cutForDisplay(item.runId, RUN_ID, "…"),
    item.threadId === null ? "-" : cutForDisplay(item.threadId, THREAD, "…"));
}

/** An RFC 3339 time (any offset, either case) as UTC to the minute, as omega deploy events shows it. */
function utc(value: string): string {
  const at = Date.parse(value);
  return cutShaped(Number.isFinite(at) ? new Date(at).toISOString() : value, TIME, DATE_SHAPE);
}

function row(ended: string, created: string, status: string, replica: string, runId: string, thread: string): string {
  return `  ${ended.padEnd(TIME)}  ${created.padEnd(TIME)}  ${status.padEnd(STATUS)}  ${replica.padEnd(REPLICA)}  ${runId.padEnd(RUN_ID)}  ${thread}`.trimEnd();
}

/** `--local-docker`: the live runtime's run index through its loopback API (see agent-server local-docker-runs.ts). Same
 * columns, --limit, --cursor, --all and --json; a stopped or unreachable runtime says so and exits 1. */
async function localRunHistoryCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const { projectRoot, name } = localManagementLocation(parsed);
  const limit = ownField(parsed, "limit"), all = ownField(parsed, "all") === true, safe = (value: string) => output.text(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");
  const pages: DeploymentRuns[] = [];
  let capped = false, cursor = ownField(parsed, "cursor"), count = 0;
  try {
    for (;;) {
      const page = await localDockerRunHistory({ projectRoot, name, ...(limit === undefined && !all ? {} : { limit: limit ?? DEPLOYMENT_RUNS_PAGE_MAX }), ...(cursor === undefined ? {} : { cursor }) });
      if (page === undefined) { io.printError(safe(notFoundLine(name, projectRoot))); return 1; }
      pages.push(page);
      count += page.runs.length;
      if (!all || page.nextCursor === null) break;
      if (pages.length >= RUN_HISTORY_PAGE_CAP || count >= RUN_HISTORY_RUN_CAP) { capped = true; break; }
      cursor = page.nextCursor;
    }
  } catch (error) { io.printError(safe(error instanceof Error ? error.message : "Could not read the run history.")); return 1; }
  if (ownField(parsed, "json") === true) {
    io.print(JSON.stringify(output.value(all ? { deployment: { name }, pages } : { deployment: { name }, ...pages[0] }), null, 2).replace(/[\u007f-\u009f]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
  } else for (const line of runLines(name, pages, all, capped)) io.print(safe(line));
  return 0;
}

import { localManagementLocation } from "./deploy-local-sbom.js";
import { notFoundLine } from "./deploy-local-management.js";
