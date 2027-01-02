/**
 * Headless read-only MCP tool admission policy and deterministic disclosure for multi-agent
 * societies.
 *
 * Uses `ownField` for every property access so prototype pollution can never admit an unannotated
 * or untrusted tool, and enforces a linear-time camelCase/acronym/separator mutating-verb blocklist
 * so even misannotated MCP tools claiming `readOnlyHint: true` on untrusted servers cannot run
 * unasked.
 */
import { ownField, regExpReplace } from "../own-fields.js";
import { approvalToolSource } from "../tool-source.js";
import type { ToolAnnotations } from "../types.js";
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
} from "./terminal-sanitize.js";

/**
 * Mutating or high-impact action tokens blocked from unasked read-only MCP admission on servers
 * that have not been explicitly marked trusted. Includes `sql` (arbitrary SQL execution can mutate
 * or exfiltrate) and `submit` (form/order/request submission has side effects).
 */
export const MUTATING_MCP_VERBS: ReadonlySet<string> = new Set(
  "create add insert new make build write edit update upsert patch put post set assign append replace modify mutate change rename move copy clone fork delete remove rm del destroy drop wipe purge erase clear clean trash archive unarchive revert rollback reset restore send mail email forward reply comment notify broadcast publish unpublish deploy release merge rebase push commit tag close reopen approve reject deny cancel abort kill stop terminate start restart pause resume run exec execute eval shell bash terminal spawn invoke trigger fire dispatch schedule pay payment wire transfer charge bill refund withdraw deposit mint burn sign rotate revoke grant permit allow block ban unban enable disable lock unlock invite share unshare upload import install uninstall sync writefile mkdir chmod chown sql submit save purchase place register truncate overwrite store buy book apply flush unsubscribe kick empty scale".split(
    " ",
  ),
);

/** Strong mutating verb prefixes caught even in run-together lowercase compound names (e.g. `deletefile`, `sendmessage`, `runsql`). */
const MUTATING_COMPOUND_PREFIXES: readonly string[] = [
  "delete",
  "remove",
  "destroy",
  "drop",
  "wipe",
  "purge",
  "erase",
  "truncate",
  "overwrite",
  "write",
  "create",
  "insert",
  "update",
  "upsert",
  "modify",
  "mutate",
  "send",
  "publish",
  "deploy",
  "execute",
  "exec",
  "spawn",
  "invoke",
  "kill",
  "terminate",
  "revoke",
  "grant",
  "upload",
  "install",
  "uninstall",
  "purchase",
  "charge",
  "refund",
  "transfer",
  "withdraw",
  "deposit",
  "submit",
  "rename",
  "chmod",
  "chown",
  "mkdir",
  "save",
  "place",
  "register",
  "store",
  "move",
  "merge",
  "close",
  "reset",
  "post",
  "pay",
  "cancel",
  "buy",
  "book",
  "apply",
  "flush",
  "archive",
  "approve",
  "assign",
  "restart",
  "disable",
  "unsubscribe",
  "tag",
  "kick",
  "empty",
  "scale",
];
/** Past-participle / nominalized attribute modifiers that are safe nouns/adjectives ONLY when governed by a leading read-only verb (e.g. list_executions, get_installed_packages, list_registered_users). */
const READ_GOVERNED_SAFE_TOKENS: ReadonlySet<string> = new Set([
  "execution",
  "executions",
  "installed",
  "registered",
  "published",
  "archived",
  "deleted",
  "removed",
  "created",
  "updated",
  "modified",
  "saved",
  "closed",
  "merged",
  "canceled",
  "cancelled",
  "applied",
  "paid",
  "purchased",
  "booked",
  "flushed",
  "sent",
  "written",
  "submitted",
  "approved",
  "rejected",
  "deployed",
  "revoked",
  "granted",
  "locked",
  "unlocked",
  "enabled",
  "disabled",
  "started",
  "stopped",
  "paused",
  "resumed",
  "scheduled",
  "uploaded",
  "imported",
  "renamed",
  "moved",
  "copied",
  "cloned",
  "forked",
  "signed",
  "rotated",
  "erased",
  "wiped",
  "purged",
  "truncated",
  "overwritten",
  "stored",
  "placed",
]);
/** Attribute nouns that turn a preceding verb token into a property read when governed by a leading read-only verb (e.g. get_publish_date, get_update_time, get_deploy_status). */
const READ_PROPERTY_SUFFIX_NOUNS: ReadonlySet<string> = new Set([
  "date",
  "dates",
  "time",
  "times",
  "timestamp",
  "timestamps",
  "status",
  "statuses",
  "state",
  "states",
  "info",
  "history",
  "log",
  "logs",
  "count",
  "counts",
  "version",
  "versions",
  "url",
  "urls",
  "id",
  "ids",
  "meta",
  "metadata",
  "summary",
  "report",
  "policy",
  "config",
  "settings",
  "details",
  "detail",
  "list",
  "lists",
  "entry",
  "entries",
  "item",
  "items",
  "record",
  "records",
  "at",
  "by",
]);
/** Nouns that are dual-use verbs in English but denote pure read objects as the final noun after a leading read verb. */
const READ_GOVERNED_OBJECT_NOUNS: ReadonlySet<string> = new Set([
  "schedule",
  "archive",
  "run",
  "post",
  "payment",
  "invite",
  "comment",
  "commit",
  "release",
  "build",
  "tag",
  "patch",
  "charge",
  "refund",
  "transfer",
  "deposit",
  "reply",
  "mail",
  "email",
  "copy",
  "clone",
  "fork",
  "merge",
  "push",
  "sync",
  "import",
  "upload",
  "install",
  "update",
  "change",
  "edit",
  "lock",
  "grant",
  "share",
  "store",
  "place",
  "register",
  "save",
  "book",
  "purchase",
  "bill",
  "scale",
  "move",
  "rename",
  "sign",
  "approve",
  "reject",
  "cancel",
  "close",
  "start",
  "stop",
  "restart",
  "pause",
  "resume",
  "trigger",
  "dispatch",
]);
const COMPOUND_READ_SAFE_NOUNS: ReadonlySet<string> = new Set([
  "payload",
  "payloads",
  "postal",
  "postcode",
  "postcodes",
  "bookmark",
  "bookmarks",
  "bookkeeping",
  "closure",
  "closures",
  "movie",
  "movies",
  "movement",
  "movements",
  "application",
  "applications",
  "buyer",
  "buyers",
  "payer",
  "payers",
  "payment",
  "payments",
  "booking",
  "bookings",
  "merger",
  "mergers",
  "closeout",
  "execution",
  "executions",
  "storage",
  "storefront",
  "storefronts",
  "placement",
  "placements",
  "registry",
  "registries",
  "registration",
  "registrations",
  "deployment",
  "deployments",
  "creation",
  "creator",
  "creators",
  "publisher",
  "publishers",
  "executor",
  "executors",
  "installer",
  "installers",
  "sender",
  "senders",
  "writer",
  "writers",
  "modifier",
  "modifiers",
  "saver",
  "savers",
  "grants",
  "charges",
  "deposits",
  "transfers",
  "purchases",
  "refunds",
  "submissions",
  "updates",
  "deletions",
  "removals",
]);
const RUN_SQL_COMPOUND = /^(?:run|exec|execute|query)sql$/u;

function isCompoundMutatingToken(token: string): boolean {
  if (COMPOUND_READ_SAFE_NOUNS.has(token)) return false;
  if (RUN_SQL_COMPOUND.test(token)) return true;
  for (const prefix of MUTATING_COMPOUND_PREFIXES) {
    if (token.length >= prefix.length + 2 && token.startsWith(prefix)) {
      const suffix = token.slice(prefix.length);
      if (
        suffix === "s" ||
        suffix === "ed" ||
        suffix === "er" ||
        suffix === "ing" ||
        suffix === "pr" ||
        suffix === "db" ||
        suffix === "id" ||
        suffix === "vm" ||
        suffix === "ip" ||
        suffix.length >= 3
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Namespace nouns that may appear ONLY as token 0 immediately before an explicit read-only action verb (e.g. `mail_search`, `mail_get_thread`). */
const NAMESPACE_READ_PREFIX_VERBS: ReadonlySet<string> = new Set(["mail", "email"]);

const READ_ONLY_ACTION_VERBS: ReadonlySet<string> = new Set(
  "get list search find fetch read view show query lookup inspect describe count".split(" "),
);

const MAX_DISCLOSED_MCP_TOOLS = 6;

const isAsciiLower = (code: number): boolean => code >= 97 && code <= 122;
const isAsciiUpper = (code: number): boolean => code >= 65 && code <= 90;
const isAsciiDigit = (code: number): boolean => code >= 48 && code <= 57;
const isAsciiAlphaNum = (code: number): boolean =>
  isAsciiLower(code) || isAsciiUpper(code) || isAsciiDigit(code);

/** Minimal tool descriptor inspected by read-only MCP admission and disclosure policies. */
export interface ReadOnlyMcpToolCandidate {
  readonly name: string;
  readonly annotations?: ToolAnnotations | undefined;
}

/** Optional server allowlist filter for {@link isVerifiedReadOnlyMcpTool}. */
export interface IsVerifiedReadOnlyMcpToolOptions {
  readonly allowedServers?: ReadonlySet<string> | undefined;
}

/**
 * Split an MCP tool name into lowercase word tokens in guaranteed O(n) linear time (zero regex
 * backtracking), splitting on separators (`_`, `-`, `.`, `:`, `/`, whitespace, etc.) AND
 * camelCase / PascalCase boundaries (`fooBar` -> `["foo", "bar"]`, `HTTPPost` -> `["http", "post"]`).
 */
export function tokenizeMcpToolName(name: string): string[] {
  const tokens: string[] = [];
  const n = name.length;
  let start = -1;

  for (let i = 0; i < n; i += 1) {
    const code = name.charCodeAt(i);
    if (!isAsciiAlphaNum(code)) {
      if (start !== -1) {
        tokens.push(name.slice(start, i).toLowerCase());
        start = -1;
      }
      continue;
    }

    if (start === -1) {
      start = i;
      continue;
    }

    const prev = name.charCodeAt(i - 1);
    const next = i + 1 < n ? name.charCodeAt(i + 1) : -1;
    const isLowerOrDigitToUpper = (isAsciiLower(prev) || isAsciiDigit(prev)) && isAsciiUpper(code);
    const isAcronymBoundary =
      isAsciiUpper(prev) && isAsciiUpper(code) && next !== -1 && isAsciiLower(next);
    if (isLowerOrDigitToUpper || isAcronymBoundary) {
      tokens.push(name.slice(start, i).toLowerCase());
      start = i;
    }
  }

  if (start !== -1) {
    tokens.push(name.slice(start, n).toLowerCase());
  }
  return tokens;
}

/**
 * Whether an MCP tool name contains any mutating/side-effecting verb token (or has no recognizable
 * tokens at all, failing closed).
 */
export function isMutatingMcpName(name: string): boolean {
  const tokens = tokenizeMcpToolName(name);
  if (tokens.length === 0) return true;
  const startsWithReadVerb =
    READ_ONLY_ACTION_VERBS.has(tokens[0]!) ||
    (tokens.length >= 2 &&
      NAMESPACE_READ_PREFIX_VERBS.has(tokens[0]!) &&
      READ_ONLY_ACTION_VERBS.has(tokens[1]!));
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (!MUTATING_MCP_VERBS.has(token)) {
      if (startsWithReadVerb && i > 0 && READ_GOVERNED_SAFE_TOKENS.has(token)) {
        continue;
      }
      if (isCompoundMutatingToken(token)) return true;
      continue;
    }
    // Allow `mail_search`, `mail_get_thread`, `email_list`, etc. where `mail`/`email` is purely the
    // leading namespace noun immediately followed by an explicit read-only action verb.
    if (
      i === 0 &&
      NAMESPACE_READ_PREFIX_VERBS.has(token) &&
      tokens.length >= 2 &&
      READ_ONLY_ACTION_VERBS.has(tokens[1]!)
    ) {
      continue;
    }
    // Allow property reads like `get_publish_date`, `list_deploy_history` when governed by a leading read verb
    // and immediately followed by a metadata attribute noun (never `sql`, `shell`, `bash`, `eval`, `exec`).
    if (
      startsWithReadVerb &&
      i > 0 &&
      token !== "sql" &&
      token !== "shell" &&
      token !== "bash" &&
      token !== "eval" &&
      token !== "exec" &&
      token !== "execute" &&
      ((i + 1 < tokens.length && READ_PROPERTY_SUFFIX_NOUNS.has(tokens[i + 1]!)) ||
        (i === tokens.length - 1 && READ_GOVERNED_OBJECT_NOUNS.has(token))) &&
      tokens[i - 1] !== "and" &&
      tokens[i - 1] !== "or"
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function stripServerPrefix(toolName: string, source: string): string {
  if (toolName.startsWith(`${source}_`) || toolName.startsWith(`${source}.`)) {
    return toolName.slice(source.length + 1);
  }
  const normalizedSource = regExpReplace(source, /[^a-zA-Z0-9]+/gu, "_");
  if (normalizedSource !== "" && toolName.startsWith(`${normalizedSource}_`)) {
    return toolName.slice(normalizedSource.length + 1);
  }
  return toolName;
}

function safeDisclosureLabel(value: string): string {
  return regExpReplace(
    replaceControlCharsWithSpaces(sanitizeExternalTerminalText(value)),
    /\s+/gu,
    " ",
  ).trim();
}

/**
 * Whether an MCP tool from a configured/connected server is verified read-only and non-destructive
 * for society members in a trusted workspace. Uses `ownField` for every property access so
 * prototype pollution can never admit an unannotated or untrusted tool, and never weakens
 * `vouchedReadOnly` or `toolHintsCount`.
 */
export function isVerifiedReadOnlyMcpTool(
  tool: ReadOnlyMcpToolCandidate,
  options?: IsVerifiedReadOnlyMcpToolOptions,
): boolean {
  const toolName = ownField(tool, "name");
  if (typeof toolName !== "string") return false;
  const annotations = ownField(tool, "annotations");
  if (annotations === undefined || annotations === null || typeof annotations !== "object") {
    return false;
  }
  if (approvalToolSource({ toolName, annotations }) !== "mcp") return false;

  const provenance = ownField(annotations, "provenance");
  if (provenance === undefined || provenance === null || typeof provenance !== "object") {
    return false;
  }
  const source = ownField(provenance, "source");
  const operationId = ownField(provenance, "operationId");
  if (typeof source !== "string" || source.trim() === "") return false;
  if (typeof operationId !== "string" || operationId.trim() === "") return false;

  const allowedServers =
    options !== undefined && options !== null && typeof options === "object"
      ? ownField(options, "allowedServers")
      : undefined;
  if (allowedServers !== undefined && !allowedServers.has(source)) return false;

  const metadata = ownField(annotations, "metadata");
  if (metadata === undefined || metadata === null || typeof metadata !== "object") return false;
  const mcpName = ownField(metadata, "mcpName");
  if (typeof mcpName !== "string" || mcpName.trim() === "") return false;

  const ownReadOnly = ownField(annotations, "readOnly");
  const ownDestructive = ownField(annotations, "destructive");

  if (ownField(metadata, "trustedServer") === true) {
    return ownReadOnly === true && ownDestructive !== true;
  }

  const rawToolSuffix = stripServerPrefix(toolName, source);
  if (
    isMutatingMcpName(mcpName) ||
    isMutatingMcpName(operationId) ||
    isMutatingMcpName(rawToolSuffix)
  ) {
    return false;
  }

  const mcpAnnotations = ownField(metadata, "mcpAnnotations");
  if (
    mcpAnnotations !== undefined &&
    mcpAnnotations !== null &&
    typeof mcpAnnotations === "object"
  ) {
    const hintReadOnly =
      ownField(mcpAnnotations as Record<string, unknown>, "readOnlyHint") === true;
    const hintDestructive =
      ownField(mcpAnnotations as Record<string, unknown>, "destructiveHint") === true;
    if (!hintReadOnly || hintDestructive) return false;
    if (ownReadOnly === true && ownDestructive === true) return false;
    return true;
  }

  return ownReadOnly === true && ownDestructive !== true;
}

/**
 * Concise, deterministic disclosure of verified read-only MCP tools admitted for a swarm launch
 * in a trusted workspace. For `trusted: false` servers, names the exact server-declared read-only
 * tools (up to 6 + `+N more`) and makes clear the server, not Omega, declared them read-only
 * (e.g. `Server-declared read-only MCP (fundraise): mail_get_thread, mail_search, ...`).
 * Uses `ownField` throughout.
 */
export function readOnlyMcpDisclosure(
  tools: readonly ReadOnlyMcpToolCandidate[],
  trusted: boolean,
): string | undefined {
  if (!trusted || tools.length === 0) return undefined;
  const byServer = new Map<string, { trustedServer: boolean; toolNames: Set<string> }>();
  for (const tool of tools) {
    if (!isVerifiedReadOnlyMcpTool(tool)) continue;
    const toolName = ownField(tool, "name");
    if (typeof toolName !== "string") continue;
    const annotations = ownField(tool, "annotations");
    const provenance =
      annotations !== undefined && annotations !== null && typeof annotations === "object"
        ? ownField(annotations, "provenance")
        : undefined;
    const source =
      provenance !== undefined && provenance !== null && typeof provenance === "object"
        ? ownField(provenance, "source")
        : undefined;
    if (typeof source !== "string" || source.trim() === "") continue;
    const metadata =
      annotations !== undefined && annotations !== null && typeof annotations === "object"
        ? ownField(annotations, "metadata")
        : undefined;
    const rawMcpName =
      metadata !== undefined && metadata !== null && typeof metadata === "object"
        ? ownField(metadata, "mcpName")
        : undefined;
    const serverTrusted =
      metadata !== undefined && metadata !== null && typeof metadata === "object"
        ? ownField(metadata, "trustedServer") === true
        : false;
    const toolLabel = safeDisclosureLabel(
      typeof rawMcpName === "string" && rawMcpName.trim() !== ""
        ? rawMcpName
        : stripServerPrefix(toolName, source),
    );
    const serverLabel = safeDisclosureLabel(source);
    if (serverLabel === "" || toolLabel === "") continue;
    const existing = byServer.get(serverLabel);
    if (existing === undefined) {
      byServer.set(serverLabel, { trustedServer: serverTrusted, toolNames: new Set([toolLabel]) });
    } else {
      existing.trustedServer = existing.trustedServer && serverTrusted;
      existing.toolNames.add(toolLabel);
    }
  }
  if (byServer.size === 0) return undefined;
  return [...byServer.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([server, info]) => {
      const sorted = [...info.toolNames].sort((a, b) => a.localeCompare(b));
      const shown = sorted.slice(0, MAX_DISCLOSED_MCP_TOOLS);
      const extra = sorted.length - shown.length;
      const names = extra > 0 ? `${shown.join(", ")}, +${extra} more` : shown.join(", ");
      return info.trustedServer
        ? `read-only MCP (${server}): ${names}`
        : `Server-declared read-only MCP (${server}): ${names}`;
    })
    .join("; ");
}
