// `omega deploy events`: a deployment's audit trail from its control plane (who changed what and when: created, each
// revision that went live or failed, rollbacks, restarts, token rotations, custom-domain changes, the delete), oldest
// first, with the control plane's check of the event chain. One request after the name lookup, never retried. The
// route is a single page without a query: --limit keeps the newest <n> events of it, in the table and in --json.
// --json prints {deployment, ...page}: the deployment and the client's typed page (contract fields only), masked like every management answer.
import type { DeploymentAuditEvent, DeploymentEvents } from "@omega/agent-server";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { cutForDisplay, cutShaped, DATE_SHAPE, HEX_SHAPE } from "./display-cut.js";
import { ownField, regExpTest } from "./own-fields.js";
import { runHistoryLimit } from "./deploy-run-history.js";

/** A mistake in how omega deploy events was called: it exits 2, before any request, as the other deploy usage errors do. */
export class DeployEventsUsageError extends Error {}

/** --id's value: a control-plane deployment id, dep- and 16 lowercase hex digits (validated while parsing). */
export function eventsDeploymentId(value: string): string {
  if (!regExpTest(/^dep-[0-9a-f]{16}$/, value)) throw new DeployEventsUsageError("--id must be a deployment id: dep- and 16 lowercase hex digits.");
  return value;
}

/** --limit's value: a whole number from 1 (validated while parsing, before any request). */
export function eventsLimit(value: string): number {
  const number = regExpTest(/^[0-9]+$/, value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < 1) throw new DeployEventsUsageError(`--limit must be a whole number from 1 to ${Number.MAX_SAFE_INTEGER}.`);
  return number;
}

/** What the events flag writes: own data on the parsed arguments, as the other management flags do. */
interface EventsDraft { readonly action: string }

interface EventsFlag {
  readonly names: readonly string[];
  readonly value?: string;
  readonly help: string;
  apply(draft: EventsDraft, value: string): void;
}

/** The flags only `omega deploy events` takes. DEPLOY_FLAGS spreads them in while deploy-command loads: rows only, no reads. */
export function eventsFlags(): EventsFlag[] {
  return [
    // Shared by run-history, where it is the page size sent to the control plane (1 to 200), parsed by its own rule.
    { names: ["--limit"], value: "<n>", help: "events: show only the newest <n> audit events (a whole number from 1; the page itself is not cut on the server); run-history: runs per page, 1 to 200 (default 50; --all: 200)", apply: (d, v) => {
      if (d.action !== "events" && d.action !== "run-history") throw new DeployEventsUsageError("--limit is for omega deploy events and run-history.");
      Object.defineProperty(d, "limit", { value: d.action === "run-history" ? runHistoryLimit(v) : eventsLimit(v), enumerable: true, configurable: true });
    } },
    { names: ["--id"], value: "<dep-id>", help: "events: the deployment id (dep-...) instead of --name; reads a deleted deployment's events, which the list does not name", apply: (d, v) => { if (d.action !== "events") throw new DeployEventsUsageError("--id is for omega deploy events."); Object.defineProperty(d, "deploymentId", { value: eventsDeploymentId(v), enumerable: true, configurable: true }); } }
  ];
}

/** `omega deploy events` in omega deploy --help: its synopsis (managementUsage("events")) and what it prints. */
export function deployEventsHelp(usage: string): string[] {
  return [
    `  ${usage}`,
    "                     the deployment's audit trail, oldest first: who created it, each revision that went live or failed,",
    "                     rollbacks, restarts, token rotations, custom-domain changes and the delete, with time (UTC), actor,",
    "                     action, revision and a short summary, and whether the control plane verified the event chain.",
    "                     A deleted deployment is not listed by name: read its events and tombstone with --id <dep-id>.",
    "                     One page; --limit shows only the newest <n> (--json too). --json prints {deployment, ...page}: the masked page (schemaVersion, deleted, events, integrity) beside the deployment."
  ];
}

export async function deployEventsCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const id = ownField(parsed, "deploymentId");
  const name = id === undefined ? managementName(parsed) : ownField(parsed, "name");
  const limit = ownField(parsed, "limit");
  const session = openManagementSession(parsed, io, output, connect);
  let result: DeploymentEvents;
  try {
    // A deleted deployment leaves the list, so --id reads its events (and tombstone) without the name lookup.
    const target = id ?? (await session.find(name!)).id;
    if (session.client.events === undefined) throw new Error("This deployment client does not support audit events.");
    result = await session.client.events(target);
  } catch (error) {
    throw managementFailure(error, parsed);
  }
  const shown = limit === undefined || limit >= result.events.length ? result.events : result.events.slice(result.events.length - limit);
  const { deploymentId, name: recorded, ...rest } = result;
  session.emit({ deployment: { id: deploymentId, name: name ?? recorded }, ...rest, events: shown }, eventLines(result, shown, name ?? result.deploymentId));
  return 0;
}

const TIME = 16, ACTOR = 24, ACTION = 32, REVISION = 10, OUTCOME = 10, SUMMARY = 72;

export function eventLines(result: DeploymentEvents, shown: readonly DeploymentAuditEvent[], fallbackName: string): string[] {
  const total = result.events.length;
  const lines = [
    `${result.name ?? fallbackName}: ${total} event${total === 1 ? "" : "s"}, oldest first${shown.length < total ? `; showing the newest ${shown.length}` : ""}.`,
    integrityLine(result)
  ];
  if (result.integrity.matchesTombstone === false) lines.push("The event log no longer matches its delete tombstone.");
  const deleted = result.deleted;
  if (deleted !== null) {
    lines.push(`Deleted ${utc(deleted.at)} UTC by ${cutForDisplay(deleted.by, ACTOR, "…")} (${deleted.operationId})${deleted.quarantined ? ", quarantined" : ""}.`);
  }
  if (shown.length === 0) { lines.push("No audit events."); return lines; }
  lines.push(row("time (UTC)", "actor", "action", "revision", "outcome", "summary"));
  for (const item of shown) {
    lines.push(row(utc(item.at), cutForDisplay(item.actorDisplayName ?? item.actor, ACTOR, "…"), cutForDisplay(item.action, ACTION, "…"),
      revisionText(item), item.outcome, cutForDisplay(summaryOf(item), SUMMARY, "…")));
  }
  return lines;
}

/** An RFC 3339 time (any offset, either case) as UTC to the minute, so rows compare at a glance. */
function utc(value: string): string {
  const at = Date.parse(value);
  return cutShaped(Number.isFinite(at) ? new Date(at).toISOString() : value, TIME, DATE_SHAPE);
}

function row(time: string, actor: string, action: string, revision: string, outcome: string, summary: string): string {
  return `  ${time.padEnd(TIME)}  ${actor.padEnd(ACTOR)}  ${action.padEnd(ACTION)}  ${revision.padEnd(REVISION)}  ${outcome.padEnd(OUTCOME)}  ${summary}`.trimEnd();
}

function integrityLine(result: DeploymentEvents): string {
  const integrity = result.integrity;
  if (integrity.verified) {
    const head = integrity.headHash === null ? "" : `, head ${cutShaped(integrity.headHash, 12, HEX_SHAPE)}`;
    return `Audit chain: verified (${integrity.count} event${integrity.count === 1 ? "" : "s"}${head}).`;
  }
  const fault = integrity.firstBreak;
  if (fault === null) return "Audit chain: NOT verified.";
  return `Audit chain: NOT verified: first break at ${fault.seq === null ? "an unnumbered line" : `seq ${fault.seq}`} (${cutForDisplay(fault.reason, 120, "…")}).`;
}

function revisionText(item: DeploymentAuditEvent): string {
  if (item.revision === null) return "-";
  return item.previousRevision !== null && item.previousRevision !== item.revision ? `r${item.previousRevision}->r${item.revision}` : `r${item.revision}`;
}

/** The event's message, then what it changed (names and counts only), then a custom domain and its certificate. */
function summaryOf(item: DeploymentAuditEvent): string {
  const parts: string[] = [];
  if (item.message !== null && item.message.trim() !== "") parts.push(item.message.trim());
  const changes = item.changes;
  if (changes !== null) {
    if (changes.env !== null) parts.push(`env +${changes.env.added.length} -${changes.env.removed.length} ~${changes.env.replaced.length}`);
    if (changes.secretRefs !== null) parts.push(`secrets +${changes.secretRefs.added.length} -${changes.secretRefs.removed.length}`);
    if (changes.size !== null) parts.push(`size ${changes.size.from ?? "-"}->${changes.size.to ?? "-"}`);
  }
  if (item.hostname !== undefined) parts.push(`${item.hostname}${item.certificate === undefined ? "" : ` certificate ${item.certificate}`}`);
  return parts.join("; ");
}
