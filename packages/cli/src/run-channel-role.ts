import { ownField } from "./own-fields.js";

// What a run's recorded metadata says of its channel delivery and deployment-stop hold, in the words Studio shows.
// The words come from the server's run view (GET /studio/v1/runs/{id}); the local durable store shows them only when a record carries that metadata.
const HELD = "Held while the deployment was stopped · ran after resume";

/** Own property `key` on a non-array object `value`, read via `ownField`, or undefined when absent. */
function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)
    ? ownField(value, key)
    : undefined;
}

/** A finite positive number, else 0. */
function positiveCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Whether a recorded `releasedAt` value parses as a finite date, matching Studio's `channel-role.ts` rule. */
function hasValidReleaseDate(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  try {
    return Number.isFinite(Date.parse(String(value)));
  } catch {
    return false;
  }
}

/** Whether a listed run row carries a non-empty own `startedBy.channel`, marking a channel-started run whose view can hold delivery or stop-hold metadata. */
export function isChannelListRow(row: unknown): boolean {
  const channel = field(field(row, "startedBy"), "channel");
  return typeof channel === "string" && channel.length > 0;
}

/** The recorded retry number and dropped duplicates, e.g. "Slack retry 2 · ran once · 1 duplicate delivery dropped". */
export function deliveryWords(view: unknown): string | undefined {
  const delivery = field(field(view, "metadata"), "channelDelivery");
  const retry = positiveCount(field(delivery, "slackRetry"));
  const dropped = positiveCount(field(delivery, "duplicatesDropped"));
  const parts: string[] = [];
  if (retry > 0) parts.push(`Slack retry ${retry} · ran once`);
  if (dropped > 0) parts.push(`${dropped} duplicate deliver${dropped === 1 ? "y" : "ies"} dropped`);
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** The recorded channel role words joined by " · ", or undefined for a run without them. */
export function channelRoleSummary(view: unknown): string | undefined {
  const releasedAt = field(field(field(view, "metadata"), "channelHeldByStop"), "releasedAt");
  const held = hasValidReleaseDate(releasedAt) ? HELD : undefined;
  const delivery = deliveryWords(view);
  if (delivery !== undefined && held !== undefined) return `${delivery} · ${held}`;
  return delivery ?? held;
}

/** A run's role words, each led by " · ", matching Studio's `channelRoleWords`. */
export function channelRoleWords(view: unknown): string {
  const summary = channelRoleSummary(view);
  return summary === undefined ? "" : ` · ${summary}`;
}

/** One `Channel: <words>` line for `omega runs get`, or undefined when the run carries no recorded channel role. */
export function channelRoleLine(view: unknown): string | undefined {
  const summary = channelRoleSummary(view);
  return summary === undefined ? undefined : `Channel: ${summary}`;
}

/** One indented `    Channel: <words>` line for `omega runs list`, or undefined when the run carries no recorded channel role. */
export function channelRoleListLine(view: unknown): string | undefined {
  const line = channelRoleLine(view);
  return line === undefined ? undefined : `    ${line}`;
}
