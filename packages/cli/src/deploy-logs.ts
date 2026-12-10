// `omega deploy logs`: print a deployment's runtime output (the default) or a revision's build and activation log from
// its control plane, as text or as one JSON object per line. --follow keeps reading and reconnects when the stream
// drops; the build log resumes after the last line read, so nothing is printed twice. Exit 0 when the log ends as
// complete, container stopped or revision log closed, else 1.
import type { DeploymentLogSource } from "@omega/agent-server";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { ownField, regExpTest } from "./own-fields.js";

export class LogFilterUsageError extends Error {}

/** Validate before connecting; a relative cutoff stays fixed throughout the stream, including reconnects. */
export function logFilters(parsed: DeployArgs): { since: number | undefined; grep: string | undefined } {
  const value = ownField(parsed, "since"), grep = ownField(parsed, "grep");
  if (grep !== undefined && (typeof grep !== "string" || grep.length === 0)) throw new LogFilterUsageError("--grep requires non-empty literal text.");
  let since: number | undefined;
  if (value !== undefined) {
    const invalid = () => new LogFilterUsageError("--since requires a duration such as 30s, 5m, 2h or 1d, or an RFC3339 timestamp.");
    if (typeof value !== "string") throw invalid();
    if (regExpTest(/^[0-9]+[smhd]$/, value)) {
      const milliseconds = Number.parseInt(value, 10) * (value.endsWith("s") ? 1000 : value.endsWith("m") ? 60_000 : value.endsWith("h") ? 3_600_000 : 86_400_000);
      since = Date.now() - milliseconds;
      if (!Number.isSafeInteger(milliseconds) || !Number.isFinite(new Date(since).getTime())) throw invalid();
    } else {
      if (!regExpTest(/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/, value)) throw invalid();
      const lastDay = new Date(0);
      lastDay.setUTCFullYear(Number(value.substring(0, 4)), Number(value.substring(5, 7)), 0);
      since = Date.parse(value.toUpperCase());
      if (Number(value.substring(8, 10)) > lastDay.getUTCDate() || !Number.isFinite(since)) throw invalid();
    }
  }
  return { since, grep };
}

export async function deployLogsCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const { since, grep } = logFilters(parsed);
  const filtered = since !== undefined || grep !== undefined;
  const name = managementName(parsed);
  const source: DeploymentLogSource = ownField(parsed, "logSource") ?? "runtime";
  const follow = ownField(parsed, "follow") === true;
  const json = ownField(parsed, "json") === true;
  const after = source === "build" ? ownField(parsed, "after") : undefined;
  const tail = source === "runtime" ? ownField(parsed, "tail") : undefined;
  const session = openManagementSession(parsed, io, output, connect);
  try {
    const found = await session.find(name);
    let revision = source === "build" ? ownField(parsed, "revision") : undefined;
    if (source === "build" && revision === undefined) {
      // Pin the revision the control plane would choose (the last change's, else the highest number), so a reconnect
      // resumes the same log.
      const detail = await session.client.get(found.id);
      const numbers = detail.revisions.map((item) => item.revision);
      revision = detail.operation?.revision ?? (numbers.length === 0 ? undefined : Math.max(...numbers));
      if (revision === undefined) throw new Error(`${name} has no revision with a build log.`);
    }
    let ended: string | null = null;
    for await (const event of session.client.logs(found.id, {
      source, follow, ...(revision === undefined ? {} : { revision }),
      ...(after === undefined ? {} : { after }), ...(tail === undefined ? {} : { tail })
    })) {
      if (event.kind === "end") ended = event.reason;
      if (event.kind === "line") {
        const at = ownField(event, "at");
        if (since !== undefined && typeof at === "string" && Date.parse(at) < since) continue;
        const rendered = json ? session.jsonLine(event) : session.safe(event.line);
        // Match the redacted line, never the raw event, JSON escaping or metadata.
        const text = json ? ownField(JSON.parse(rendered) as { line: string }, "line") ?? "" : rendered;
        if (grep === undefined || text.includes(grep)) io.print(rendered);
      } else if (json) {
        if (!filtered) io.print(session.jsonLine(event));
      } else if (event.reason !== "complete") io.printError(session.safe(`Log ended: ${event.reason}`));
    }
    // Any other end (nothing is running, the runtime log is unavailable) means the log could not be read: a script
    // must be able to tell.
    return ended === null || CLEAN_ENDS.includes(ended) ? 0 : 1;
  } catch (error) {
    throw managementFailure(error, parsed);
  }
}

/** The end reasons of a log that was read to its end. */
const CLEAN_ENDS: readonly string[] = ["complete", "container stopped", "revision log closed"];
