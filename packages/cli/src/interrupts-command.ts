/**
 * `omega interrupts list|get|resolve`: the pauses on a Studio server that wait on a person (approvals, wait answers,
 * breakpoints and tool calls), as the SDK's `client.interrupts` reads and decides them. `list` sends one
 * GET /studio/v1/interrupts with only the filters the server takes (status, threadId, runId) and pages the answer here;
 * `get` sends one GET /studio/v1/interrupts/<id>, adding one GET /studio/v1/info only for an edited approval holding a
 * withheld marker; `resolve` sends one POST /studio/v1/interrupts/<id>/resolve with the
 * decision (`prefer: respond-async`, so the answer comes once the run has taken it) and is never retried. With `--edit`
 * or `--edits-file`, `resolve` first reads GET /studio/v1/interrupts/<id> to validate the edited arguments against the
 * server-exposed schema and build the full `edits` object Studio sends. Every option is checked before any token read or request.
 */
import { readJsonInputFile } from "./runs-remote.js";
import {
  actorWords, argumentText, editedArgumentRows, EDITED_VALUE_WITHHELD,
  type EditedArgumentRow
} from "./interrupt-decision-words.js";
import {
  gatherInterruptEdits, mergeEditPatch, parseInterruptEdits, validateAndMergeInterruptEdits
} from "./interrupt-edits.js";
import {
  InvalidResponseError, RemoteError, RemoteStatusError, segment, studioReadCommand, UsageError, wholeOption,
  type StudioReadCommand, type StudioReadContext, type StudioReadIo
} from "./studio-read-remote.js";

const CONNECTION = "[--server <url> --token-file <path>]";
export const INTERRUPTS_COMMAND_USAGE = [
  `omega interrupts list [--status pending|resolved|withdrawn|all] [--thread <id>] [--run <id>] [--limit <n>] [--offset <n>] [--json] ${CONNECTION}`,
  `omega interrupts get <interruptId> [--json] ${CONNECTION}`,
  `omega interrupts resolve <interruptId> (--approve [--edit <name>=<json>]... [--edits-file <path>] | --reject | --continue | --answer <json> | --answer-file <path>) [--reason <text>] [--json] ${CONNECTION}`
];
// The server's values (packages/studio-protocol/src/interrupt.ts): list statuses, and a decision reason's length.
const STATUSES = ["pending", "resolved", "withdrawn", "all"];
const REASON_LIMIT = 2000;
const DECISIONS = ["--approve", "--reject", "--continue", "--answer", "--answer-file"] as const;
const SUMMARY_FIELDS = ["id", "runId", "threadId", "entryId", "kind", "nodeId", "label", "reason", "decisions", "status", "createdAt",
  "updatedAt", "expiresAt"];
/** How much of a label or reason one list row shows. */
const SUMMARY_CHARS = 80;

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? value[key] : undefined; }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function nullableText(value: unknown): boolean { return value === null || typeof value === "string"; }
function validInterrupt(value: unknown): boolean {
  return object(value) && text(field(value, "id")) && text(field(value, "runId")) && nullableText(field(value, "threadId"))
    && text(field(value, "kind")) && text(field(value, "status")) && typeof field(value, "reason") === "string"
    && typeof field(value, "createdAt") === "string" && (!Object.hasOwn(value, "label") || nullableText(field(value, "label")))
    && (!Object.hasOwn(value, "decisions") || (Array.isArray(field(value, "decisions")) && (field(value, "decisions") as unknown[]).every(text)));
}
function summary(item: unknown): Record<string, unknown> {
  return Object.fromEntries(SUMMARY_FIELDS.filter((key) => object(item) && Object.hasOwn(item, key)).map((key) => [key, field(item, key)]));
}
/** A thread or run id sent as a query value: 1 to 4096 characters of well-formed text. */
function filterId(options: ReadonlyMap<string, string>, name: string): void {
  const value = options.get(name);
  if (value === undefined) return;
  let wellFormed = value.length <= 4096;
  if (wellFormed) try { encodeURIComponent(value); } catch { wellFormed = false; }
  if (!wellFormed) throw new UsageError(`${name} is an id of 1 to 4096 characters.`);
}
function hasEditOptions(options: ReadonlyMap<string, string>, edits: readonly string[]): boolean {
  return edits.length > 0 || options.has("--edit") || options.has("--edits-file");
}
function decisionOf(options: ReadonlyMap<string, string>, edits: readonly string[] = []): (typeof DECISIONS)[number] {
  const given = DECISIONS.filter((name) => options.has(name));
  const editing = hasEditOptions(options, edits);
  if (editing && given.some((name) => name !== "--approve")) {
    throw new UsageError("--edit and --edits-file only go with --approve: remove the edits or use --approve.");
  }
  if (given.length === 0 && editing) return "--approve";
  if (given.length !== 1) {
    throw new UsageError("Choose one decision: --approve (with optional --edit / --edits-file), --reject, --continue, --answer <json> or --answer-file <path>.");
  }
  return given[0]!;
}
function parseAnswer(raw: string): unknown {
  try { return JSON.parse(raw) as unknown; } catch { throw new UsageError("--answer must hold JSON, such as '{\"plan\": \"pro\"}' or '\"yes\"'."); }
}
function joined(value: unknown): string {
  return Array.isArray(value) && value.length > 0 ? value.map(String).join(", ") : "-";
}

/** The status refusals a decision or read names in its own words: a missing interrupt, or the server's code. */
function refusal(error: unknown, interruptId?: string): unknown {
  if (!(error instanceof RemoteStatusError) || (error.status >= 300 && error.status < 400)) return error;
  if (error.status === 404) return new RemoteError("interrupt not found");
  const why = error.status === 409 ? "the interrupt was already decided, or its run no longer waits there"
    : error.status === 422 ? "the decision does not fit this interrupt" : "the server refused the request";
  const next = error.status === 409 && interruptId !== undefined
    ? ` Run \`omega interrupts get ${interruptId}\` to inspect the recorded decision.` : "";
  return new RemoteError(`${error.code === undefined ? "" : `${error.code}: `}${why} (HTTP ${error.status}).${next}`);
}

async function list(context: StudioReadContext): Promise<string> {
  const { options } = context;
  const status = options.get("--status"), thread = options.get("--thread"), run = options.get("--run");
  // Built as a literal (own data properties only), never by assignment onto an object that inherits from Object.prototype.
  const query: Record<string, string> = {
    ...(status === undefined ? {} : { status }),
    ...(thread === undefined ? {} : { threadId: thread }),
    ...(run === undefined ? {} : { runId: run })
  };
  const answer = await context.get("/interrupts", query);
  const items = field(answer, "interrupts"), pending = field(answer, "pending");
  if (!Array.isArray(items) || !items.every(validInterrupt) || !Number.isSafeInteger(pending) || (pending as number) < 0) {
    throw new InvalidResponseError("GET /studio/v1/interrupts answered without a list of interrupts. Check that the URL is an Omega agent server.");
  }
  const offset = wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "");
  const limit = wholeOption(options, "--limit", items.length, 1, 1000, "");
  const shown = items.slice(offset, offset + limit);
  if (options.has("--json")) return context.json({ interrupts: shown.map(summary), pending });
  const footer = `${String(pending)} pending on the server\n`;
  if (!shown.length) return `(no interrupts)\n${footer}`;
  const rows = shown.map((item) => {
    const label = field(item, "label");
    const about = context.clip(typeof label === "string" && label.trim() !== "" ? label : String(field(item, "reason")), SUMMARY_CHARS);
    return context.line([field(item, "id"), field(item, "runId"), field(item, "threadId") ?? "-", field(item, "kind"), field(item, "status"),
      about, field(item, "createdAt")].join("  "));
  });
  return ["ID  RUN  THREAD  KIND  STATUS  SUMMARY  CREATED\n", ...rows, footer].join("");
}

function details(context: StudioReadContext, item: unknown, rows: readonly EditedArgumentRow[] | undefined): string {
  const whole = { cut: false } as const;
  const input = field(item, "input");
  const lines = [
    context.line(`Interrupt  ${String(field(item, "id"))}`, whole),
    context.line(`Status     ${String(field(item, "status"))}`),
    context.line(`Kind       ${String(field(item, "kind"))}`),
    context.line(`Run        ${String(field(item, "runId"))}`, whole),
    context.line(`Thread     ${String(field(item, "threadId") ?? "-")}`, whole)
  ];
  const entry = field(item, "entryId"), node = field(item, "nodeId"), label = field(item, "label");
  if (text(entry)) lines.push(context.line(`Entry      ${entry}`, whole));
  if (text(node)) lines.push(context.line(`Node       ${node}${text(label) ? ` (${label})` : ""}`));
  const child = field(item, "childNodeId"), childLabel = field(item, "childLabel");
  if (text(child)) lines.push(context.line(`Child      ${child}${text(childLabel) ? ` (${childLabel})` : ""}`));
  lines.push(context.line(`Created    ${String(field(item, "createdAt"))}`));
  const expires = field(item, "expiresAt");
  if (text(expires)) lines.push(context.line(`Expires    ${expires}`));
  // The whole question: a person decides on it, so it is never cut.
  lines.push(context.line(`Reason     ${String(field(item, "reason"))}`, whole));
  lines.push(context.line(`Decisions  ${joined(field(item, "decisions"))}`));
  const tool = field(item, "tool");
  if (object(tool) && text(field(tool, "toolName"))) {
    const risk = field(tool, "risk");
    lines.push(context.line(`Tool       ${String(field(tool, "toolName"))}${text(risk) ? ` (risk ${risk})` : ""}`, whole));
  }
  if (Object.hasOwn(item as object, "input")) {
    lines.push(context.line(`Input      ${JSON.stringify(field(item, "input"))}${rows !== undefined ? " (as asked, before the edit)" : ""}`, whole));
  }
  const schema = field(item, "answerSchema");
  if (object(schema)) lines.push(context.line(`Schema     ${JSON.stringify(schema)}`, whole));
  const breakpoint = field(item, "breakpoint");
  if (object(breakpoint)) {
    lines.push(context.line(`Breakpoint before ${joined(field(breakpoint, "before"))}; after ${joined(field(breakpoint, "after"))}; ` +
      `next ${joined(field(breakpoint, "nextNodeIds"))}`));
  }
  const resolution = field(item, "resolution");
  if (object(resolution)) {
    const actor = field(resolution, "actor"), actorText = typeof actor === "string" ? actorWords(actor) : String(actor);
    lines.push(context.line(`Resolved   ${String(field(resolution, "decision"))}${rows !== undefined ? " with edits" : ""} by ` +
      `${actorText}${actorText !== String(actor) ? ` (${String(actor)})` : ""} at ${String(field(resolution, "resolvedAt"))} ` +
      `(receipt ${String(field(resolution, "receiptId"))})`));
    const reason = field(resolution, "reason"), answer = field(resolution, "answer");
    if (text(reason)) lines.push(context.line(`Why        ${reason}`, whole));
    if (answer !== null && answer !== undefined) lines.push(context.line(`Answer     ${JSON.stringify(answer)}`, whole));
    if (rows !== undefined) lines.push(...editedArgumentLines(context, rows));
  }
  return lines.join("");
}

async function captureOff(context: StudioReadContext): Promise<boolean> {
  try {
    const info = await context.get("/info");
    const capabilities = field(info, "capabilities");
    if (!Array.isArray(capabilities) || !capabilities.every((value) => typeof value === "string")) return false;
    return capabilities.includes("content-lane-off") || (capabilities.includes("chat") && !capabilities.includes("call-try"));
  } catch {
    return false;
  }
}

function editedArgumentLines(context: StudioReadContext, rows: readonly EditedArgumentRow[]): string[] {
  const whole = { cut: false } as const;
  if (rows.length === 0) return [context.line("Runs with  (no arguments)", whole)];
  const out: string[] = [];
  for (const [index, row] of rows.entries()) {
    const prefix = index === 0 ? "Runs with  " : "           ";
    const value = row.withheld ? EDITED_VALUE_WITHHELD : argumentText(row.value);
    const marker = !row.edited ? "" : Object.hasOwn(row, "was") ? ` (edited; was ${argumentText(row.was)})` : " (edited; not in the request)";
    out.push(context.line(`${prefix}${row.name}: ${value}${marker}`, whole));
  }
  return out;
}

async function resolveEditedRows(context: StudioReadContext, item: unknown): Promise<readonly EditedArgumentRow[] | undefined> {
  const candidate = editedArgumentRows(item, true);
  const capture = candidate?.some((row) => row.withheld) === true ? await captureOff(context) : false;
  return editedArgumentRows(item, capture);
}

async function get(context: StudioReadContext): Promise<string> {
  const path = `/interrupts/${segment(context.arguments[0]!)!}`;
  let item: unknown;
  try { item = await context.get(path); } catch (error) { throw refusal(error); }
  if (!validInterrupt(item)) {
    throw new InvalidResponseError(`GET /studio/v1${path} answered without an interrupt. Check that the URL is an Omega agent server.`);
  }
  const rows = await resolveEditedRows(context, item);
  if (context.options.has("--json")) {
    if (rows === undefined) return context.json(item);
    // Spread defines each own member, a top-level "__proto__" one included (Object.assign would call its setter).
    return context.json({ ...(item as Record<string, unknown>), editedArguments: rows });
  }
  return details(context, item, rows);
}

async function resolve(context: StudioReadContext, rawEdits: readonly string[]): Promise<string> {
  const { options } = context;
  const interruptId = context.arguments[0]!;
  const flag = decisionOf(options, rawEdits);
  const body: Record<string, unknown> = { decision: flag === "--answer-file" ? "answer" : flag.slice(2) };
  const reason = options.get("--reason");
  if (reason !== undefined) body.reason = reason;
  if (flag === "--answer") body.answer = parseAnswer(options.get("--answer")!);
  if (flag === "--answer-file") body.answer = await readJsonInputFile(options.get("--answer-file")!, "--answer-file");
  const encodedId = segment(interruptId)!;
  if (hasEditOptions(options, rawEdits)) {
    const editsFile = options.get("--edits-file");
    const fileValue = editsFile === undefined ? undefined : await readJsonInputFile(editsFile, "--edits-file");
    const patch = mergeEditPatch(fileValue, parseInterruptEdits(rawEdits));
    const readPath = `/interrupts/${encodedId}`;
    let current: unknown;
    try { current = await context.get(readPath); } catch (error) { throw refusal(error, interruptId); }
    if (!validInterrupt(current)) {
      throw new InvalidResponseError(`GET /studio/v1${readPath} answered without an interrupt. Check that the URL is an Omega agent server.`);
    }
    body.edits = validateAndMergeInterruptEdits(interruptId, current, patch);
  }
  const path = `/interrupts/${encodedId}/resolve`;
  let answer: unknown;
  try { answer = await context.write(path, body); } catch (error) { throw refusal(error, interruptId); }
  const decided = field(answer, "interrupt"), receipt = field(answer, "receipt"), run = field(answer, "run");
  if (!validInterrupt(decided) || !text(field(receipt, "id"))) {
    throw new InvalidResponseError(`POST /studio/v1${path} answered without the decided interrupt and its receipt.`);
  }
  const rows = await resolveEditedRows(context, decided);
  if (options.has("--json")) {
    if (rows === undefined) return context.json(answer);
    return context.json({ ...(answer as Record<string, unknown>), decision: "approve with edits", editedArguments: rows });
  }
  const runStatus = field(run, "status");
  const runSuffix = text(field(run, "id")) ? `; run ${String(field(run, "id"))}${text(runStatus) ? ` is ${runStatus}` : ""}` : "";
  if (rows === undefined) {
    return context.line(`Resolved ${String(field(decided, "id"))}: ${String(field(field(decided, "resolution"), "decision") ?? body.decision)} ` +
      `(receipt ${String(field(receipt, "id"))})${runSuffix}`);
  }
  const whole = { cut: false } as const;
  const resolution = field(decided, "resolution");
  const actor = field(resolution, "actor");
  const actorText = typeof actor === "string" ? actorWords(actor) : undefined;
  const actorSuffix = actorText === undefined ? "" : actorText !== String(actor) ? ` by ${actorText} (${String(actor)})` : ` by ${actorText}`;
  const lines = [
    context.line(`Resolved ${String(field(decided, "id"))}: approve with edits${actorSuffix} (receipt ${String(field(receipt, "id"))})${runSuffix}`, whole)
  ];
  if (Object.hasOwn(decided as object, "input")) {
    lines.push(context.line(`Input      ${JSON.stringify(field(decided, "input"))} (as asked, before the edit)`, whole));
  }
  const why = field(resolution, "reason");
  if (text(why)) lines.push(context.line(`Why        ${why}`, whole));
  lines.push(...editedArgumentLines(context, rows));
  return lines.join("");
}

function commandFor(rawEdits: readonly string[]): StudioReadCommand {
  return {
    family: "interrupts",
    noun: "Interrupt",
    env: { server: "OMEGA_INTERRUPTS_SERVER", tokenFile: "OMEGA_INTERRUPTS_TOKEN_FILE" },
    usage: INTERRUPTS_COMMAND_USAGE,
    actions: {
      list: { values: ["--status", "--thread", "--run", "--limit", "--offset"], switches: [] },
      get: { values: [], switches: [], arguments: 1 },
      resolve: { values: ["--answer", "--answer-file", "--reason", "--edit", "--edits-file"], switches: ["--approve", "--reject", "--continue"], arguments: 1 }
    },
    check(action, options, args) {
      if (action === "list") {
        const status = options.get("--status");
        if (status !== undefined && !STATUSES.includes(status)) throw new UsageError("--status is pending, resolved, withdrawn or all.");
        filterId(options, "--thread"); filterId(options, "--run");
        wholeOption(options, "--limit", 1000, 1, 1000, "--limit is a whole number from 1 to 1000 (default: every interrupt the server lists).");
        wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "--offset is a whole number, 0 or more (default 0).");
        return;
      }
      if (segment(args[0]!) === undefined) throw new UsageError("The interrupt id must be sent as one URL path segment: 1 to 4096 characters, not . or ..");
      if (action !== "resolve") return;
      const flag = decisionOf(options, rawEdits);
      const reason = options.get("--reason");
      if (reason !== undefined && reason.length > REASON_LIMIT) throw new UsageError(`--reason is at most ${REASON_LIMIT} characters.`);
      if (flag === "--reject" && (reason === undefined || reason.trim() === "")) throw new UsageError("--reject needs --reason <text>: the server keeps it on the receipt.");
      if (flag === "--answer") parseAnswer(options.get("--answer")!);
      if (rawEdits.length > 0) parseInterruptEdits(rawEdits);
    },
    run(action, context) {
      return action === "list" ? list(context) : action === "get" ? get(context) : resolve(context, rawEdits);
    }
  };
}

export function interruptsCommand(args: readonly string[], io: StudioReadIo = {}): Promise<number> {
  const gathered = gatherInterruptEdits(args);
  return studioReadCommand(commandFor(gathered.edits), gathered.args, io);
}
