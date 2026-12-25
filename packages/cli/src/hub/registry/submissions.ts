/**
 * `omega hub status [id]`: your submissions to the registry, or one of them, as its submitter sees it:
 * the state and what it means, the automated check findings when they failed, the maintainer's reason
 * and file-and-line notes when one decided, and the confirmed disclosure once it was approved. There
 * is no reply field: you answer a change request by publishing a new upload.
 */
import type { RegistryClient, RegistryDisclosure } from "./client.js";

export interface Submission {
  readonly id: string;
  readonly publisher: string;
  readonly channel: string;
  readonly status: string;
  readonly statusText: string;
  readonly name: string | null;
  readonly version: string | null;
  readonly hints?: { readonly name?: string | null; readonly version?: string | null };
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly report?: { readonly steps?: readonly { readonly id: string; readonly status: string; readonly findings?: readonly Finding[] }[] } | null;
  readonly checkSummary?: { readonly steps?: Record<string, string> } | null;
  readonly decision?: { readonly decision: string; readonly reason: string | null; readonly notes?: readonly { readonly file: string; readonly line?: number | null; readonly note: string }[] } | null;
  readonly confirmedDisclosure?: RegistryDisclosure | null;
  readonly published?: string | null;
  readonly url: string;
}

interface Finding {
  readonly rule?: string;
  readonly file?: string;
  readonly line?: number | null;
  readonly message?: string;
  readonly fix?: string;
  readonly severity?: string;
}

/** States after which nothing more happens without you (or a maintainer). */
export const SETTLED = new Set(["checks_failed", "check_error", "in_review", "changes_requested", "rejected", "approved", "withdrawn", "superseded"]);
/** States that mean the upload will not be published as it is. */
export const NOT_PUBLISHED = new Set(["checks_failed", "changes_requested", "rejected", "withdrawn", "superseded"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pad = (text: string, width: number) => (text.length >= width ? `${text.slice(0, width - 1)}…` : text.padEnd(width));
const refOf = (sub: Submission) => `${sub.publisher}/${sub.name ?? sub.hints?.name ?? "?"}@${sub.version ?? sub.hints?.version ?? "?"}`;
const where = (file?: string, line?: number | null) => `${file || "(entry)"}${line ? `:${line}` : ""}`;

export function renderSubmissions(subs: readonly Submission[]): string {
  if (subs.length === 0) return "No submissions yet. Publish one: omega hub publish <folder>\n";
  const lines = [`${pad("ID", 10)} ${pad("ENTRY", 44)} ${pad("STATUS", 18)} UPDATED`];
  for (const sub of subs) lines.push(`${pad(cutForDisplay(sub.id, 8), 10)} ${pad(refOf(sub), 44)} ${pad(sub.status, 18)} ${cutShaped(sub.updatedAt, 16, DATE_SHAPE).replace("T", " ")}`);
  return `${lines.join("\n")}\nOne in full: omega hub status <id>\n`;
}

export function renderSubmission(sub: Submission): string {
  const lines = [`Submission ${sub.id} · ${refOf(sub)} · ${sub.channel}`, `Status: ${sub.status}. ${sub.statusText}`];
  const steps = sub.checkSummary?.steps ?? Object.fromEntries((sub.report?.steps ?? []).map((step) => [step.id, step.status]));
  if (Object.keys(steps).length > 0) lines.push(`Checks: ${Object.entries(steps).map(([id, status]) => `${id} ${status}`).join(", ")}`);
  const findings = (sub.report?.steps ?? []).flatMap((step) => (step.findings ?? []).filter((item) => item.severity !== "flag"));
  if (findings.length > 0) {
    lines.push("", "Findings to fix:");
    for (const item of findings) lines.push(`  ${item.rule ?? "?"} ${where(item.file, item.line)}: ${item.message ?? ""}${item.fix ? `\n       fix: ${item.fix}` : ""}`);
  }
  if (sub.decision) {
    lines.push("", `Decision: ${sub.decision.decision.replace("_", " ")}${sub.decision.reason ? `. ${sub.decision.reason}` : ""}`);
    const notes = sub.decision.notes ?? [];
    if (notes.length > 0) {
      lines.push("Reviewer notes:");
      for (const note of notes) lines.push(`  ${where(note.file, note.line)} ${note.note}`);
    }
  }
  if (sub.published) lines.push("", `Published as ${sub.published}. Add it: omega hub add hub:${sub.published}`);
  if (sub.confirmedDisclosure) {
    const d = sub.confirmedDisclosure;
    lines.push("Disclosure, confirmed in review:", `  ${d.summary}`, `  Network: ${d.network}`, `  Files: ${d.files}`, `  Shell: ${d.shell}`, `  Keeps running: ${d.background}`, `  Credentials: ${d.credentials}`);
  }
  lines.push("", ...(sub.url ? [`Status page: ${sub.url}`, ""] : []));
  return lines.join("\n");
}

/** Find a submission by its full id, or by the short id `status` prints (a unique prefix of your own). */
export async function findSubmission(client: RegistryClient, id: string): Promise<Submission | string> {
  if (UUID.test(id)) return client.json<Submission>(`/submissions/${id}`, isSubmission, { auth: true });
  if (!/^[0-9a-f-]{4,36}$/.test(id)) return `"${id}" is not a submission id; omega hub status lists yours`;
  const mine = (await client.json<Submission[]>("/submissions", isSubmissionList, { auth: true })).filter((sub) => sub.id.startsWith(id));
  if (mine.length === 1) return client.json<Submission>(`/submissions/${(mine[0] as Submission).id}`, isSubmission, { auth: true });
  return mine.length === 0 ? `no submission of yours starts with ${id}` : `${mine.length} of your submissions start with ${id}; give more of the id`;
}

export async function statusCommand(client: RegistryClient, id: string | undefined, json: boolean, out: (text: string) => void): Promise<number> {
  if (id === undefined) {
    const subs = await client.json<Submission[]>("/submissions", isSubmissionList, { auth: true });
    out(json ? `${JSON.stringify({ schema: "omega-hub-submissions/v1", registry: client.registry, submissions: subs })}\n` : renderSubmissions(subs));
    return 0;
  }
  const found = await findSubmission(client, id);
  if (typeof found === "string") {
    out(`${found}.\n`);
    return 3;
  }
  out(json ? `${JSON.stringify({ schema: "omega-hub-submission/v1", registry: client.registry, submission: found })}\n` : renderSubmission(found));
  return 0;
}

/** Poll until the submission settles (or `limitMs` passes); returns the last state seen. */
export async function waitForSubmission(client: RegistryClient, id: string, options: { pollMs: number; limitMs: number; sleep: (ms: number) => Promise<void>; out: (text: string) => void }): Promise<Submission> {
  let last = "";
  for (let waited = 0; ; waited += options.pollMs) {
    const sub = await client.json<Submission>(`/submissions/${id}`, isSubmission, { auth: true });
    if (sub.status !== last) options.out(`  ${sub.status}: ${sub.statusText}\n`);
    last = sub.status;
    if (SETTLED.has(sub.status) || waited >= options.limitMs) return sub;
    await options.sleep(options.pollMs);
  }
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay, cutShaped, DATE_SHAPE } from "../../display-cut.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isSubmission, isSubmissionList } from "./answers.js";
