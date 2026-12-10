/**
 * `omega approvals list|get|decide`: every pause on a Studio server that waits on a yes (a tool call, a workflow approval
 * step, a wait's answer, a breakpoint), read as the one approval record (`omega.approval/v1`, studio-protocol approvals.ts)
 * each surface renders. `list` sends one GET /studio/v1/approvals with the filters and the page (`limit`, `cursor`) as the
 * server's query; `get` sends one GET /studio/v1/approvals/<id>; `decide` sends one POST /studio/v1/approvals/<id>/decide
 * with the decision (`prefer: respond-async`) and is not retried. Every option is checked before any token read or request.
 * The CLI package does not depend on @omega/studio-protocol, so the few names it needs are mirrored here (and pinned by
 * approvals-command.test.ts against the protocol's source).
 */
import { readJsonInputFile, type RemoteRefusal } from "./runs-remote.js";
import {
  InvalidResponseError, RemoteError, RemoteStatusError, segment, studioReadCommand, UsageError, wholeOption,
  type StudioReadCommand, type StudioReadContext, type StudioReadIo
} from "./studio-read-remote.js";

const CONNECTION = "[--server <url> --token-file <path>]";
export const APPROVALS_COMMAND_USAGE = [
  `omega approvals list [--status pending|resolved|withdrawn|expired|all] [--run <id>] [--thread <id>] [--kind tool|interrupt|orchestration-script|studio-decision] [--limit <n>] [--cursor <c>] [--json] ${CONNECTION}`,
  `omega approvals get <approvalId> [--json] ${CONNECTION}`,
  `omega approvals decide <approvalId> (--approve | --deny --reason <text> | --edit <key=value> ... | --edits-file <path> | --respond <text> | --answer <json> | --continue) [--reason <text>] [--subject-sha256 <hex>] [--json] ${CONNECTION}`
];

/** studio-protocol approvals.ts `ApprovalDecisionKind`. */
export type ApprovalDecisionKind = "approve" | "deny" | "edit" | "respond" | "answer" | "continue";
// The server's values (studio-protocol approvals.ts and interrupt.ts): statuses a list takes, record kinds, the reason
// and response limits, and the record schema id.
const SCHEMA = "omega.approval/v1";
const STATUSES = ["pending", "resolved", "withdrawn", "expired", "all"];
const KINDS = ["tool", "interrupt", "orchestration-script", "studio-decision"];
const REASON_LIMIT = 2000;
const SHA256 = /^[0-9a-f]{64}$/;
const RESPONSE_LIMIT = 16 * 1024;
const EDITS_LIMIT = 100;
const LIST_LIMIT = 200;
const DECISIONS = ["--approve", "--deny", "--edit", "--respond", "--answer", "--continue"] as const;
/** How much of a title one list row shows. */
const TITLE_CHARS = 80;

/** One line naming who decided, as every surface prints it (studio-protocol approvals.ts `approvalOutcomeLine`). */
export function approvalOutcomeLine(decision: ApprovalDecisionKind, display: string, reason?: string): string {
  if (decision === "approve" || decision === "edit") return `Approved by ${display}`;
  if (decision === "deny") return reason === undefined || reason.trim() === "" ? `Denied by ${display}` : `Denied by ${display}: ${reason}`;
  if (decision === "respond" || decision === "answer") return `Answered by ${display}`;
  return `Continued by ${display}`;
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? value[key] : undefined; }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function optionalText(value: unknown, key: string): boolean { return !object(value) || !Object.hasOwn(value, key) || typeof value[key] === "string"; }
function texts(value: unknown): value is string[] { return Array.isArray(value) && value.every(text); }
function decisionKind(value: unknown): value is ApprovalDecisionKind {
  return value === "approve" || value === "deny" || value === "edit" || value === "respond" || value === "answer" || value === "continue";
}
function validRecord(value: unknown): boolean {
  const times = field(value, "times"), resolution = field(value, "resolution");
  return object(value) && field(value, "schema") === SCHEMA && text(field(value, "id")) && text(field(value, "runId"))
    && optionalText(value, "threadId") && text(field(value, "kind")) && text(field(value, "source")) && typeof field(value, "title") === "string"
    && text(field(value, "status")) && texts(field(value, "allowed")) && object(field(value, "subject")) && object(field(value, "whoMayDecide"))
    && object(times) && typeof field(times, "requestedAt") === "string"
    && (!Object.hasOwn(value, "resolution") || (object(resolution) && decisionKind(field(resolution, "decision")) && object(field(resolution, "actor"))));
}
/** A run, thread or cursor sent as a query value: 1 to 4096 characters of well-formed text. */
function queryText(options: ReadonlyMap<string, string>, name: string): void {
  const value = options.get(name);
  if (value === undefined) return;
  let wellFormed = value.length <= 4096;
  if (wellFormed) try { encodeURIComponent(value); } catch { wellFormed = false; }
  if (!wellFormed) throw new UsageError(`${name} is 1 to 4096 characters of text.`);
}
function decisionOf(options: ReadonlyMap<string, string>): ApprovalDecisionKind {
  const given = DECISIONS.filter((name) => name === "--edit" ? options.has("--edit") || options.has("--edits-file") : options.has(name));
  if (given.length !== 1) {
    throw new UsageError("Choose one decision: --approve, --deny --reason <text>, --edit <key=value> (or --edits-file <path>), --respond <text>, --answer <json> or --continue.");
  }
  return given[0]!.slice(2) as ApprovalDecisionKind;
}
function parseAnswer(raw: string): unknown {
  try { return JSON.parse(raw) as unknown; } catch { throw new UsageError("--answer must hold JSON, such as '{\"plan\": \"pro\"}' or '\"yes\"'."); }
}
/** `key=value`: the value as JSON when it parses, else as the string written. */
function parseEdit(raw: string): readonly [string, unknown] {
  const at = raw.indexOf("=");
  if (at <= 0) throw new UsageError("--edit takes key=value, such as --edit to=ada@example.com or --edit count=3.");
  const key = raw.slice(0, at), value = raw.slice(at + 1);
  try { return [key, JSON.parse(value) as unknown]; } catch { return [key, value]; }
}
function parseEdits(raws: readonly string[]): Array<readonly [string, unknown]> {
  const pairs = raws.map(parseEdit), keys = new Set<string>();
  for (const [key] of pairs) {
    if (keys.has(key)) throw new UsageError(`--edit names ${key} more than once.`);
    keys.add(key);
  }
  if (pairs.length > EDITS_LIMIT) throw new UsageError(`--edit changes at most ${EDITS_LIMIT} keys.`);
  return pairs;
}
function joined(value: unknown): string {
  return Array.isArray(value) && value.length > 0 ? value.map(String).join(", ") : "-";
}

/** The status refusals a read or decision names in its own words: a missing approval, or the server's refusal and code. */
function refusal(error: unknown): unknown {
  if (!(error instanceof RemoteStatusError) || (error.status >= 300 && error.status < 400)) return error;
  if (error.status === 404) return new RemoteError("approval not found");
  const given: RemoteRefusal | undefined = error.refusal;
  if (given !== undefined) return new RemoteError(`${given.code}: ${given.cause} Next: ${given.next} (HTTP ${error.status})`);
  const why = error.status === 403 ? "you may not decide this approval"
    : error.status === 409 ? "the approval was already decided another way, or its run is past it"
      : error.status === 422 ? "the decision does not fit this approval" : "the server refused the request";
  return new RemoteError(`${error.code === undefined ? "" : `${error.code}: `}${why} (HTTP ${error.status}).`);
}

async function list(context: StudioReadContext): Promise<string> {
  const { options } = context;
  const value = (name: string) => options.get(name);
  // Built as a literal (own data properties only), not by assignment onto an object that inherits from Object.prototype.
  const given: Array<readonly [string, string | undefined]> = [
    ["status", value("--status")], ["runId", value("--run")], ["threadId", value("--thread")], ["kind", value("--kind")],
    ["limit", value("--limit")], ["cursor", value("--cursor")]
  ];
  const query: Record<string, string> = Object.fromEntries(given.filter((entry): entry is readonly [string, string] => entry[1] !== undefined));
  const answer = await context.get("/approvals", query);
  const items = field(answer, "approvals"), pending = field(answer, "pending"), next = field(answer, "next");
  if (!Array.isArray(items) || !items.every(validRecord) || !Number.isSafeInteger(pending) || (pending as number) < 0
    || (object(answer) && Object.hasOwn(answer, "next") && !text(next))) {
    throw new InvalidResponseError("GET /studio/v1/approvals answered without a list of approvals. Check that the URL is an Omega agent server.");
  }
  if (options.has("--json")) return context.json(answer);
  const footer = [`${String(pending)} pending on the server\n`, ...(text(next) ? [context.line(`More: --cursor ${next}`, { cut: false })] : [])];
  if (!items.length) return ["(no approvals)\n", ...footer].join("");
  const rows = items.map((item) => context.line([field(item, "id"), field(item, "runId"), field(item, "kind"), field(item, "status"),
    field(item, "risk") ?? "-", context.clip(String(field(item, "title")), TITLE_CHARS), field(field(item, "times"), "requestedAt")].join("  ")));
  return ["ID  RUN  KIND  STATUS  RISK  TITLE  REQUESTED\n", ...rows, ...footer].join("");
}

function details(context: StudioReadContext, item: unknown): string {
  const whole = { cut: false } as const;
  const put = (label: string, value: string, options?: { readonly cut?: boolean }) => context.line(`${label.padEnd(10)} ${value}`, options);
  const lines = [put("Approval", String(field(item, "id")), whole), put("Title", String(field(item, "title")), whole),
    put("Status", String(field(item, "status"))), put("Kind", `${String(field(item, "kind"))} (source ${String(field(item, "source"))})`),
    put("Run", String(field(item, "runId")), whole), put("Thread", String(field(item, "threadId") ?? "-"), whole)];
  const risk = field(item, "risk"), detail = field(item, "detail");
  if (text(risk)) lines.push(put("Risk", risk));
  // Why it needs a yes and what a deny does: a person decides on it, so it is not cut.
  if (text(detail)) lines.push(put("Detail", detail, whole));
  const subject = field(item, "subject");
  const subjectHash = field(item, "subjectSha256");
  if (typeof subjectHash === "string" && SHA256.test(subjectHash)) lines.push(put("Subject", subjectHash, whole));
  const tool = field(subject, "tool"), call = field(subject, "callId"), node = field(subject, "nodeId"), label = field(subject, "label");
  if (text(tool)) lines.push(put("Tool", `${tool}${text(call) ? ` (call ${call})` : ""}`, whole));
  if (object(subject) && Object.hasOwn(subject, "arguments")) lines.push(put("Arguments", JSON.stringify(field(subject, "arguments")), whole));
  const argv = field(subject, "argv"), destination = field(subject, "destination");
  if (texts(argv)) lines.push(put("Argv", JSON.stringify(argv), whole));
  if (text(destination)) lines.push(put("To", destination, whole));
  if (text(node)) lines.push(put("Node", `${node}${text(label) ? ` (${label})` : ""}`));
  if (field(item, "kind") === "orchestration-script") lines.push(...scriptLines(context, put, subject));
  lines.push(put("Allowed", joined(field(item, "allowed"))));
  const offered = field(item, "allowed");
  if (field(item, "kind") === "orchestration-script" && Array.isArray(offered) && !offered.includes("approve")) {
    lines.push(context.line("Approve offered: no", whole));
  }
  const onDeny = field(item, "onDeny");
  if (text(onDeny)) lines.push(put("On deny", onDeny));
  const who = field(item, "whoMayDecide"), roles = field(who, "roles"), approvers = field(who, "approvers"), channel = field(who, "channel");
  const parts = [...(texts(roles) && roles.length ? [`roles ${roles.join(", ")}`] : []),
    ...(texts(approvers) && approvers.length ? [`approvers ${approvers.join(", ")}`] : []), ...(text(channel) ? [`channel ${channel}`] : [])];
  lines.push(put("Who", parts.length ? parts.join("; ") : "-"));
  const times = field(item, "times"), expires = field(times, "expiresAt"), decidedAt = field(times, "decidedAt");
  lines.push(put("Requested", String(field(times, "requestedAt"))));
  if (text(expires)) lines.push(put("Expires", expires));
  if (text(decidedAt)) lines.push(put("Decided", decidedAt));
  const resolution = field(item, "resolution");
  if (object(resolution)) {
    lines.push(put("Outcome", outcome(resolution), whole));
    // A deny's reason is already in the Outcome line.
    const why = field(resolution, "reason");
    if (field(resolution, "decision") !== "deny" && text(why) && why.trim() !== "") lines.push(put("Reason", why, whole));
    const edits = field(resolution, "edits"), response = field(resolution, "response"), answer = field(resolution, "answer");
    if (object(edits)) lines.push(put("Edits", JSON.stringify(edits), whole));
    if (text(response)) lines.push(put("Response", response, whole));
    else if (Object.hasOwn(resolution, "answer")) lines.push(put("Answer", JSON.stringify(answer), whole));
    const receipt = field(resolution, "receiptId");
    if (text(receipt)) lines.push(put("Receipt", receipt, whole));
  }
  const links = field(item, "links");
  const shown = ["run", "chat", "inbox"].filter((key) => text(field(links, key))).map((key) => `${key} ${String(field(links, key))}`);
  if (shown.length) lines.push(put("Links", shown.join("; "), whole));
  return lines.join("");
}

/** The script a chat waits on: its card label, size, name and the masked text the sha256 covers, as plain text. */
function scriptLines(
  context: StudioReadContext,
  put: (label: string, value: string, options?: { readonly cut?: boolean }) => string,
  subject: unknown
): string[] {
  const whole = { cut: false } as const;
  const out: string[] = [];
  const label = field(subject, "label"), name = field(subject, "name"), bytes = field(subject, "bytes"), count = field(subject, "lines");
  const body = field(subject, "text"), withheld = field(subject, "textWithheld");
  if (text(label)) out.push(put("Script", label, whole));
  if (text(name)) out.push(put("Name", name, whole));
  if (typeof bytes === "number" && Number.isSafeInteger(bytes)) out.push(put("Bytes", String(bytes)));
  if (typeof count === "number" && Number.isSafeInteger(count)) out.push(put("Lines", String(count)));
  if (typeof body === "string") {
    out.push(put("Text", "(masked; the Subject sha256 covers this text)", whole));
    for (const row of body.split("\n")) out.push(context.line(`  | ${row}`, whole));
  } else if (text(withheld)) {
    out.push(put("Text", `not shown (${withheld})`, whole));
  }
  return out;
}

/** The resolution's outcome line: the decision, the actor's display, and a deny's reason. */
function outcome(resolution: unknown): string {
  const decision = field(resolution, "decision"), display = field(field(resolution, "actor"), "display"), reason = field(resolution, "reason");
  return approvalOutcomeLine(decisionKind(decision) ? decision : "approve", text(display) ? display : "-", text(reason) ? reason : undefined);
}

async function get(context: StudioReadContext): Promise<string> {
  const path = `/approvals/${segment(context.arguments[0]!)!}`;
  let item: unknown;
  try { item = await context.get(path); } catch (error) { throw refusal(error); }
  if (!validRecord(item)) {
    throw new InvalidResponseError(`GET /studio/v1${path} answered without an approval. Check that the URL is an Omega agent server.`);
  }
  return context.options.has("--json") ? context.json(item) : details(context, item);
}

async function decide(context: StudioReadContext, edits: readonly string[]): Promise<string> {
  const { options } = context;
  const decision = decisionOf(options);
  const reason = options.get("--reason");
  const body: Record<string, unknown> = { decision, ...(reason === undefined ? {} : { reason }) };
  if (decision === "edit") {
    const file = options.get("--edits-file");
    const base = file === undefined ? {} : await readJsonInputFile(file, "--edits-file");
    if (!object(base)) throw new UsageError("--edits-file must hold a JSON object of the argument keys to change.");
    const merged = Object.fromEntries([...Object.entries(base), ...parseEdits(edits)]);
    const count = Object.keys(merged).length;
    if (count === 0 || count > EDITS_LIMIT) throw new UsageError(`An edit changes 1 to ${EDITS_LIMIT} argument keys.`);
    body.edits = merged;
  }
  if (decision === "respond") body.response = options.get("--respond")!;
  if (decision === "answer") body.answer = parseAnswer(options.get("--answer")!);
  const id = segment(context.arguments[0]!)!;
  const path = `/approvals/${id}/decide`;
  // The hash the person saw: the one pinned with --subject-sha256, else the record's own, read just before the one POST.
  let seen = options.get("--subject-sha256");
  if (seen === undefined) {
    let record: unknown;
    try { record = await context.get(`/approvals/${id}`); } catch (error) {
      // The read is a GET (read access to runs); a decide alone needs runs:update, so a refused read says how to decide without it.
      if (error instanceof RemoteStatusError && error.status === 403) {
        throw new RemoteError("reading the approval before deciding was refused (HTTP 403): the read needs read access to runs. Pass --subject-sha256 <hex> to decide without the read.");
      }
      throw refusal(error);
    }
    if (!validRecord(record)) throw new InvalidResponseError(`GET /studio/v1/approvals/${id} answered without an approval. Check that the URL is an Omega agent server.`);
    const hash = field(record, "subjectSha256");
    if (typeof hash === "string" && SHA256.test(hash)) seen = hash;
  }
  if (seen !== undefined) body.subjectSha256 = seen;
  let answer: unknown;
  try { answer = await context.write(path, body); } catch (error) { throw refusal(error); }
  const approval = field(answer, "approval");
  if (!validRecord(approval) || !object(field(approval, "resolution"))) {
    throw new InvalidResponseError(`POST /studio/v1${path} answered without the decided approval.`);
  }
  if (options.has("--json")) return context.json(answer);
  const resolution = field(approval, "resolution"), receipt = field(answer, "receiptId") ?? field(resolution, "receiptId");
  const taken = String(field(resolution, "decision")), decidedId = String(field(approval, "id")), receiptText = text(receipt) ? ` (receipt ${receipt})` : "";
  const head = field(answer, "duplicate") === true ? `Already decided ${decidedId} the same way: ${taken}${receiptText}; nothing changed`
    : `Decided ${decidedId}: ${taken}${receiptText}`;
  return context.line(head, { cut: false }) + context.line(outcome(resolution), { cut: false });
}

function commandFor(edits: readonly string[]): StudioReadCommand {
  return {
    family: "approvals",
    noun: "Approval",
    env: { server: "OMEGA_APPROVALS_SERVER", tokenFile: "OMEGA_APPROVALS_TOKEN_FILE" },
    usage: APPROVALS_COMMAND_USAGE,
    actions: {
      list: { values: ["--status", "--run", "--thread", "--kind", "--limit", "--cursor"], switches: [] },
      get: { values: [], switches: [], arguments: 1 },
      decide: { values: ["--reason", "--edit", "--edits-file", "--respond", "--answer", "--subject-sha256"], switches: ["--approve", "--deny", "--continue"], arguments: 1 }
    },
    check(action, options, args) {
      if (action === "list") {
        const status = options.get("--status"), kind = options.get("--kind");
        if (status !== undefined && !STATUSES.includes(status)) throw new UsageError("--status is pending, resolved, withdrawn, expired or all.");
        if (kind !== undefined && !KINDS.includes(kind)) throw new UsageError("--kind is tool, interrupt, orchestration-script or studio-decision.");
        queryText(options, "--run"); queryText(options, "--thread"); queryText(options, "--cursor");
        wholeOption(options, "--limit", 50, 1, LIST_LIMIT, `--limit is a whole number from 1 to ${LIST_LIMIT} (the server's default is 50).`);
        return;
      }
      if (segment(args[0]!) === undefined) throw new UsageError("The approval id must be sent as one URL path segment: 1 to 4096 characters, not . or ..");
      if (action !== "decide") return;
      const decision = decisionOf(options);
      const reason = options.get("--reason");
      if (reason !== undefined && reason.length > REASON_LIMIT) throw new UsageError(`--reason is at most ${REASON_LIMIT} characters.`);
      if (decision === "deny" && (reason === undefined || reason.trim() === "")) {
        throw new UsageError("--deny needs --reason <text>: the server keeps it on the receipt and shows it to the run.");
      }
      const pinned = options.get("--subject-sha256");
      if (pinned !== undefined && !SHA256.test(pinned)) throw new UsageError("--subject-sha256 is 64 lowercase hex characters: the subjectSha256 that omega approvals get printed.");
      if (decision === "edit") parseEdits(edits);
      if (decision === "answer") parseAnswer(options.get("--answer")!);
      if (decision === "respond") {
        const response = options.get("--respond")!;
        if (response.trim() === "" || Buffer.byteLength(response, "utf8") > RESPONSE_LIMIT) {
          throw new UsageError(`--respond is the text the model receives instead of the tool's result: 1 to ${RESPONSE_LIMIT} bytes.`);
        }
      }
    },
    run(action, context) {
      return action === "list" ? list(context) : action === "get" ? get(context) : decide(context, edits);
    }
  };
}

/**
 * `--edit` may be given more than once; the shared parser takes each option once, so every `--edit <value>` before `--`
 * is gathered here and only the first is handed on (it marks the decision; a missing value is left for the parser to refuse).
 */
function gatherEdits(args: readonly string[]): { readonly args: string[]; readonly edits: string[] } {
  if (args[0] !== "decide") return { args: [...args], edits: [] };
  const kept: string[] = [], edits: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!, value = args[i + 1];
    if (arg === "--") { kept.push(...args.slice(i)); break; }
    if (arg === "--edit" && value !== undefined && value.length > 0 && !value.startsWith("--")) {
      if (!edits.length) kept.push(arg, value);
      edits.push(value); i++;
      continue;
    }
    kept.push(arg);
  }
  return { args: kept, edits };
}

export function approvalsCommand(args: readonly string[], io: StudioReadIo = {}): Promise<number> {
  const gathered = gatherEdits(args);
  return studioReadCommand(commandFor(gathered.edits), gathered.args, io);
}
