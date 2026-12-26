// What `omega dev` prints when it starts: where Studio is, what the project holds (with each entry's load
// error and its fix), the worker running its code (and its debugger), whether that code traces to Future AGI,
// and where runs are kept; and, when a reload changes it, whether the code now traces. Never an env value.

import { studioPlatformLink, type StudioRetentionReport, type StudioServerHandle, type StudioWorkerInfo } from "@omega/studio";
import { resolveFutureAgiTracingConfig } from "@omega/core";
import { cannotRunLine, problemLine } from "./dev-human-print.js";
import { STUDIO_KEY_FILE, type StudioKeyOrigin } from "./dev-key.js";

export const STUDIO_DEV_HEADER = "Omega Studio · running on this machine · Ctrl-C stops it";
export const STUDIO_DEV_TRACING_ON =
  "Tracing to Future AGI is on (FI_API_KEY and FI_SECRET_KEY are set); OMEGA_FI_TRACING=off keeps traces on this machine";

/** A failure may follow committed deletions; do not infer a deletion count from the error. */
export function retentionFailureLine(error: unknown): string {
  return `Studio could not finish retention (${retentionFailureReason(error)}); Studio tries again at its next hourly pass`;
}

/** What omega dev prints when a new worker (a reload) changed whether the project's code traces to Future AGI. */
export function tracingChangeLine(tracing: "on" | "off"): string {
  return tracing === "on" ? STUDIO_DEV_TRACING_ON : "Tracing to Future AGI is off; traces stay on this machine";
}

/** The worker as the start lines read it: its state, and whether the code it runs traces to Future AGI. */
export interface StudioDevPrintWorker {
  info(): StudioWorkerInfo;
  /** Read in the worker after the project's env was applied: the same value `GET /studio/v1/info` reports. */
  tracing(): "on" | "off";
}

/** Where the start lines point besides Studio itself, and what the link's key is. */
export interface StudioDevPrintPlace {
  /** The Future AGI app the "Open in Future AGI" link opens (it must be one of the server's embed origins). */
  readonly platformOrigin?: string;
  /** Where the link's key came from: this project's key kept across starts (OD-1 b), new, or just replaced. */
  readonly key?: StudioKeyOrigin;
  /**
   * True when these lines go to a terminal. A listing that does not (a script, CI, a log) leaves the key out of every
   * link it prints and says where the key is; a framed page gets its key from Future AGI (J07 A27).
   */
  readonly terminal?: boolean;
}

/** "Open in Future AGI: <link>" when the app the link opens may frame this server, else nothing (both start prints); `<key>` in place of the key off a terminal. */
export function platformLinkLine(server: Pick<StudioServerHandle, "embedOrigins" | "url" | "token">, platformOrigin: string | undefined, terminal = true): string | undefined {
  if (platformOrigin === undefined || !server.embedOrigins.includes(platformOrigin)) return undefined;
  return `Open in Future AGI: ${studioPlatformLink(platformOrigin, server.url, terminal ? server.token : "<key>")}`;
}

/** What the Entries line says the worker does when a project file changes (--reload; `omega dev --help` has the rest). */
function workerReloadText(reload: StudioWorkerInfo["reload"]): string {
  return reload === "off" ? "not watching for changes" : reload === "defer" ? "reloads on save after runs finish" : "reloads on save";
}

export function printStudioDevStart(
  server: StudioServerHandle, storePath: string, print: (line: string) => void, tokenFile?: string, worker?: StudioDevPrintWorker,
  place: StudioDevPrintPlace = {}
): void {
  print(STUDIO_DEV_HEADER);
  if (place.terminal !== true) {
    for (const line of keylessLinkLines(server.url, place.key, server.embedOrigins.length > 0)) print(line);
  } else { // RC walk 7 R5: the key note rides on the link line (the link stays the first token after "Open "); a new or env key keeps its own line
    const note = place.key === undefined ? "the link carries the key for this server" : place.key === "kept" || place.key === "new" ? `key: ${STUDIO_KEY_FILE.split("\\").join("/")}; the link works after a restart on the same host and port` : undefined;
    print(note === undefined ? `Open ${server.pageUrl}` : `Open ${server.pageUrl}   (${note})`);
    if (note === undefined && place.key !== undefined) print(keyLine(place.key));
  }
  const embedders = server.embedOrigins;
  const platform = platformLinkLine(server, place.platformOrigin, place.terminal === true);
  if (platform !== undefined) print(platform);
  if (embedders.length > 0) print(`  Pages on ${embedders.join(", ")} may frame Studio; the embed protocol hands a framed page its key over postMessage`);
  if (tokenFile !== undefined) print(`The key is also in ${tokenFile} (readable only by you; removed on exit only if still this start's export)`);
  if (server.allowedOrigins.length > 0) print(`Also answering browser pages on ${server.allowedOrigins.join(", ")}`);
  const entries = server.project.entries;
  // Ready means the server can run it (what `GET /studio/v1/entries` reports as `runnable`): it has an app to run on.
  const ready = entries.filter((entry) => entry.body?.fixture !== undefined);
  const info = worker?.info();
  const running = info === undefined || info.pid === null ? "" : ` · worker pid ${info.pid}, ${workerReloadText(info.reload)}`;
  print(`Entries: ${ready.map((entry) => entry.id).join(", ") || "none"} (${ready.length} of ${entries.length} ready)${running}`);
  if (ready.length === 0) for (const skipped of server.project.skippedConfigs ?? []) print(`  ${skipped.file} was not loaded: ${skipped.reason} Fix: ${skipped.fix}`); // A skipped langgraph.json explains an empty list; then one line per entry that did not load or cannot run: what is wrong and the fix.
  for (const entry of entries) {
    if (entry.loadError !== undefined) print(`  ${problemLine(entry.id, entry.loadError.message, entry.loadError.hint)}`);
    else if (entry.body !== undefined && entry.body.fixture === undefined) print(`  ${cannotRunLine(entry.id, entry.kind)}`);
  }
  if (info !== undefined && info.pid !== null && info.inspector !== null) print(`Debugger: ${info.inspector} (the worker's Node inspector, on this machine only)`);
  // The project's env reaches only the worker, so its tracing state is the worker's, not this process's.
  const tracing = worker !== undefined ? worker.tracing() === "on" : resolveFutureAgiTracingConfig(process.env) !== undefined;
  if (tracing) print(STUDIO_DEV_TRACING_ON);
  const cleanup = retentionLine(server.retention);
  if (cleanup !== undefined) print(cleanup);
  const recovered = server.recoveredRunIds.length;
  if (recovered > 0) {
    const runs = recovered === 1 ? "1 run was" : `${recovered} runs were`;
    print(`${runs} cut off when an earlier omega dev stopped; they show as interrupted and Continue finishes them`);
  }
  // Last, so a reader that waits for this line has seen every line before it.
  print(`Runs are kept in ${storePath} (this machine only)`);
}

/**
 * The local link without its key, where the key is, and the one command that prints a working link: a listing that is
 * not a terminal (a script, CI, a log). The plain address opens as printed (Studio then asks for the key); the command
 * is the one the 401 (studio request-gate.ts) and Studio's key card (studio-ui key-facts-copy.ts) give, and it reads
 * the key from OMEGA_STUDIO_TOKEN when the key comes from that variable. No key value is in these lines.
 */
export function keylessLinkLines(url: string, origin: StudioKeyOrigin | undefined, framed = true): string[] {
  const file = STUDIO_KEY_FILE.split("\\").join("/");
  const where = origin === "environment" ? "; it comes from OMEGA_STUDIO_TOKEN and is not saved to the project key file" : origin === undefined ? "" : `; it is in ${file}, readable only by you` +
    (origin === "rotated" ? " (a new key: links with the old key cannot open this server)" : "");
  const key = origin === "environment" ? "$OMEGA_STUDIO_TOKEN" : `$(cat ${file})`;
  return [`Open ${url}/`, `  The key is left out because this output is not a terminal${framed ? " and pages may frame Studio" : ""}${where}.`,
    `  To print a working link with the key, run this in the project: echo "${url}/#t=${key}"`];
}

/**
 * What the clean-up at this start removed, undefined when nothing. The first pass ends before the start is printed and the
 * others follow at once, so what they have left is said too ("up to": beyond the size limit it stops once there is room).
 */
export function retentionLine(report: Pick<StudioRetentionReport, "deletedRunIds"> & Partial<Pick<StudioRetentionReport, "remaining" | "overBudget">>): string | undefined {
  const removed = report.deletedRunIds.length, more = report.remaining ?? 0;
  if (removed === 0) return undefined;
  const following = more === 0 ? "" : ` and is removing ${report.overBudget === true ? "up to " : ""}${more} more`;
  return `Retention removed ${removed === 1 ? "1 ended run" : `${removed} ended runs`}${following}, older than 30 days or beyond 2 GB. A chat goes only as a whole, by the age of its last message.`;
}

/** What the printed link's key is: this project's, kept across starts (OD-1 b), new, or just replaced. */
export function keyLine(origin: StudioKeyOrigin): string {
  if (origin === "environment") return "  The link carries the key supplied through OMEGA_STUDIO_TOKEN; it is not saved to the project key file."; const where = `${STUDIO_KEY_FILE.split("\\").join("/")}, readable only by you`;
  if (origin === "rotated") return `  The link carries this project's new key (${where}); links with the old key cannot open this server. Other instances still running keep their keys.`;
  return `  Key: ${STUDIO_KEY_FILE.split("\\").join("/")} (only you can read it); the link works after a restart on the same host and port.`;
}

function retentionFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message === "database is locked" || message === "disk I/O error" ? message : "storage error";
}
