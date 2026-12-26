import { regExpTest } from "./own-fields.js";

/**
 * evidence-ledger — a session/turn-scoped, tool-agnostic ledger of WHERE a turn's factual
 * evidence actually came from, plus a pre-finalize gate that bounces a research-type turn
 * whose answer rests on a single origin with no independent confirmation.
 *
 * WHY THIS EXISTS. A model can research on the open web, find one page that states a value, and
 * commit it without an independent cross-check. Prompt-only verification can be satisfied by an
 * unsupported self-report. This ledger instead counts the DISTINCT origins the turn's successful
 * retrieval tools actually read and turns "second source missing" into one bounded corrective
 * continuation — no claim extraction and no model in the accounting loop.
 *
 * WHAT COUNTS AS AN ORIGIN. Only successful retrievals of a specific page over the open web:
 * the URL target of `web_fetch` / `fetch_url` / a URL-carrying browser call, and (for
 * URL-less browser reads like `browser_snapshot`) the origin of the last SUCCESSFUL browser
 * navigation — a failed open must not launder its target into evidence for the page that was
 * already showing. `web_search` is discovery, not sourcing: it marks the turn as internet
 * research but contributes no origin (a snippets-only answer therefore gates as "no source
 * page was opened"). Origins are registrable-domain-ish keys (hostname minus subdomains,
 * keeping common multi-part public suffixes like `co.uk` intact); bare IP literals and
 * loopback/private hosts are NOT web origins — that keeps local app-automation lanes
 * (IP:port/localhost sites driven through browser tools) out of the gate entirely.
 *
 * WHAT COUNTS AS AN INDEPENDENT CONFIRMATION. A second distinct origin. A successful interpreter
 * run or matched successful orchestration-script run is useful observed computation, but cannot
 * certify itself and therefore does not waive diversity. No public certification seam exists before
 * a real trusted host authority is available.
 *
 * ADVISORY-THEN-LABEL, NEVER A BLOCK. The gate fires at most once per turn (the host runs a
 * single continuation, then re-checks and emits an unresolved receipt if the answer is still
 * single-source). Nothing is blocked and no content is rewritten; the correction is text the
 * model reads. Generic by construction: keyed on origin diversity, with ordinary computation
 * tracked only as observation — no task ids, source-specific rules, or reference knowledge.
 */

export const OMEGA_EVIDENCE_LEDGER_PROTOCOL = "omega-evidence-ledger/v1" as const;

/** Verification strength tier for primary-source evidence gating. */
export type EvidenceTier = "PROVEN_100" | "HIGH" | "UNCERTAIN";

/** Primary acquisition or verification method backing a candidate proof. */
export type EvidenceMethod =
  | "local_file"
  | "mediawiki_rev"
  | "wayback"
  | "official_api"
  | "visual_inspect"
  | "computation"
  | "web_secondary"
  | "ungrounded";

/** Structured primary-source proof attached to a candidate answer. */
export interface EvidenceProof {
  readonly tier: EvidenceTier;
  readonly sourceUri?: string;
  readonly method?: EvidenceMethod;
  readonly summary?: string;
}

/** Monotonic numeric rank for comparing EvidenceTier strength. */
export function evidenceTierRank(tier: EvidenceTier | undefined): number {
  switch (tier) {
    case "PROVEN_100":
      return 3;
    case "HIGH":
      return 2;
    case "UNCERTAIN":
      return 1;
    default:
      return 0;
  }
}

/** The internet-research tools: calling one marks a turn as research even before any page opens. */
const INTERNET_RESEARCH_TOOLS: ReadonlySet<string> = new Set(["web_search", "web_fetch", "web_fetch_many", "fetch_url"]);
/** Local-execution tools whose successful compute is observed, without certifying it. */
const LOCAL_EXEC_TOOLS: ReadonlySet<string> = new Set(["shell", "terminal_exec"]);
/** Tool whose completed zero-lane envelope contributes observed compute without certification. */
const ORCHESTRATION_SCRIPT_TOOL = "run_orchestration_script";
const BROWSER_TOOL = /^browser_/iu;
/** Browser results that read or navigate page content, excluding action echoes such as type/fill. */
const BROWSER_SOURCE_TEXT_TOOLS: ReadonlySet<string> = new Set([
  "browser_dom_query",
  "browser_links",
  "browser_navigate",
  "browser_open",
  "browser_read_record",
  "browser_snapshot",
  "browser_table_aggregate",
]);
const BROWSER_INPUT_TOOLS: ReadonlySet<string> = new Set([
  "browser_fill_form",
  "browser_press_key",
  "browser_select",
  "browser_type",
]);
const BROWSER_EXPLICIT_NAVIGATION_TOOLS: ReadonlySet<string> = new Set([
  "browser_open",
]);
const BROWSER_DOM_QUERY_PROTOCOL = "omega-browser-dom-query/v0";
const BROWSER_DOM_QUERY_SOURCES: ReadonlySet<string> = new Set([
  "text",
  "href",
  "id",
  "role",
  "aria-label",
  "title",
  "name",
  "type",
]);
const STRUCTURED_SPREADSHEET_TOOL = "extract_spreadsheet";
/**
 * A successful local-exec result counts as observed computation only when the command line ran an
 * interpreter or aggregation utility — not a bare `ls`/`echo`/`cat`. Network fetches (curl/wget)
 * alone do not match; `curl … | jq …` does, and correctly so (that IS local aggregation). A matched
 * successful orchestration-script result with a done zero-lane envelope also counts as observed
 * computation, with no certification.
 */
const LOCAL_COMPUTE_RE = /\b(?:python(?:\d(?:\.\d+)?)?|node|deno|bun|ruby|perl|php|lua|Rscript|sqlite3|jq|[gnm]?awk|bc|dc|expr)\b/iu;

function hasShellArithmeticExpansion(text: string): boolean {
  let pos = 0;
  while (pos < text.length) {
    const open = text.indexOf("$((", pos);
    if (open < 0) return false;
    const firstParen = text.indexOf(")", open + 3);
    if (firstParen < 0) return false;
    if (firstParen > open + 3 && text.startsWith("))", firstParen)) return true;
    pos = firstParen + 1;
  }
  return false;
}
/**
 * Common two-label public suffixes: for these the registrable key keeps THREE labels
 * (`bbc.co.uk`), so distinct sites under them are not collapsed into the suffix itself.
 * TLD structure only — no site-specific content.
 */
const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  "ac.jp", "ac.kr", "ac.uk", "co.in", "co.jp", "co.kr", "co.nz", "co.uk", "co.za",
  "com.ar", "com.au", "com.br", "com.cn", "com.co", "com.hk", "com.mx", "com.pl",
  "com.sg", "com.tr", "com.tw", "edu.au", "gov.au", "gov.in", "gov.uk", "net.au",
  "or.jp", "org.au", "org.nz", "org.uk",
]);

const MAX_PENDING_CALLS = 2048;
const MAX_ORIGINS = 2048;
const MAX_STRUCTURED_ROWS = 512;
const MAX_STRUCTURED_ROW_CHARS = 8_192;
const MAX_SOURCE_TEXTS = 512;
const MAX_SOURCE_TEXT_CHARS = 16_384;
/**
 * A quote shorter than this proves nothing: brief generic phrases ("the report said") match
 * opened-source text by accident. The floor keeps quote presence a meaningful evidence signal.
 */
const MIN_SOURCE_QUOTE_CHARS = 24;

/** Generic schema labels used only to avoid treating a leading header row as a data record. */
const HEADER_LABEL_TOKENS: ReadonlySet<string> = new Set([
  "category", "date", "description", "id", "identifier", "item", "label", "link", "name",
  "source", "status", "title", "type", "url", "value", "year",
]);

export interface EvidenceLedgerSnapshot {
  readonly protocol: typeof OMEGA_EVIDENCE_LEDGER_PROTOCOL;
  /** All web-research calls attempted this turn (browser_* + internet tools), ok or not. */
  readonly researchCalls: number;
  /** Subset that is unambiguous open-web research (web_search / web_fetch / fetch_url). */
  readonly internetResearchCalls: number;
  /** Successful tool results attributed to a web origin. */
  readonly receipts: number;
  /** Distinct web origins the turn's successful retrievals read, in first-seen order. */
  readonly origins: readonly string[];
  readonly distinctOrigins: number;
  /** A successful local interpreter/aggregation or artifact-backed compute was observed. */
  readonly computeObserved: boolean;
  /** No trusted certification seam currently exists, so this remains false. */
  readonly certifiedRecomputeEvidence: boolean;
  /**
   * @deprecated Retained for snapshot compatibility. Its old observation-derived meaning was
   * unsafe; it now aliases certified status and therefore remains false without a trusted seam.
   */
  readonly recomputeEvidence: boolean;
  /** A completed XLSX extraction exposed at least one multi-row data set this turn. */
  readonly structuredSpreadsheetRows: number;
  /** Extracted data rows whose own identifying text appeared in a successfully opened source. */
  readonly structuredRowsCoveredBySources: number;
  /** Physical row references still lacking row-specific source evidence. Values are never retained here. */
  readonly structuredRowsUncovered: readonly string[];
  /** The extractor did not provide enough metadata to prove whether the leading row is structural. */
  readonly structuredLeadingStructureAmbiguous: boolean;
  /**
   * A bound overflowed, so absence of a second origin can no longer be proven; the gate reports
   * nothing rather than guess (same honesty rule as the browser grounding ledger).
   */
  readonly truncated: boolean;
}

export interface EvidenceLedger {
  /** Observe one tool CALL. Replaying the same id at completion is idempotent. */
  noteToolCall(call: { readonly id?: string; readonly name: string; readonly args?: unknown }): void;
  /**
   * Observe one tool RESULT: only a successful result turns the call's target into evidence.
   * An orchestration-script result contributes only when matched to its call by tool-call id;
   * a call without an id is not correlated.
   */
  noteToolResult(result: {
    readonly id?: string;
    readonly name: string;
    readonly ok: boolean;
    readonly content?: unknown;
  }): void;
  /** Record observation from the saved-artifact tracker; observation grants no diversity waiver. */
  noteArtifactBackedComputeObserved(): void;
  /** @deprecated Observation-only alias; use `noteArtifactBackedComputeObserved`. */
  noteArtifactBackedCompute(): void;
  /**
   * True when the quote (normalized) appears verbatim in at least one opened-source text collected
   * this turn — never a tainted browser page, and never a quote the model could have laundered
   * through its own typed input. Quotes below the minimum normalized length never match: presence
   * is an evidence signal, not a fuzzy vibe. Positive selection only — when the ledger truncated,
   * absence proves nothing, so callers must treat "no match" as "unproven", never as "absent".
   */
  hasSourceQuote(quote: string): boolean;
  snapshot(): EvidenceLedgerSnapshot;
  readonly truncated: boolean;
}

interface PendingCall {
  readonly originCandidate?: string;
  readonly urlCandidate?: string;
  readonly requestInputEchoes?: readonly string[];
  readonly browserNavigation: boolean;
  readonly compute: boolean;
  readonly orchestrationScript: boolean;
  readonly spreadsheetRequest?: SpreadsheetRequest;
}

interface SpreadsheetRequest {
  readonly path: string;
  readonly row: number;
  readonly rowOffset: number;
  readonly sheetIndex?: number;
  readonly sheet?: string;
}

interface StructuredRowFragment {
  readonly offset: number;
  readonly text: string;
}

interface StructuredRowAccumulator {
  readonly workbook: string;
  readonly sheetIndex: number;
  readonly row: number;
  readonly fragments: Map<number, StructuredRowFragment>;
  totalChars?: number;
}

interface SuccessfulSourceText {
  readonly text: string;
  /** Request/form values active when this text was read; never exposed in snapshots. */
  readonly inputEchoes: readonly string[];
  /** Any input-capable browser action touched the page since the last proven source transition. */
  readonly browserPageTainted: boolean;
}

/**
 * Registrable-domain-ish origin key for a URL, or `undefined` when the host is not open-web
 * evidence (bare IP literal, localhost, loopback/private host). Subdomains collapse to the
 * registrable key, so `en.wikipedia.org` and `wikipedia.org` are ONE origin while
 * `bbc.co.uk` and `cnn.co.uk` stay distinct.
 */
export function evidenceOriginKey(urlText: string): string | undefined {
  let host: string;
  try {
    host = new URL(urlText).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (host.length === 0 || host === "localhost" || host.endsWith(".local") || host.endsWith(".localhost")) {
    return undefined;
  }
  // Bare IP literals (v4, or a bracketed/normalized v6) identify a machine, not an independent
  // source — and they are exactly how local app lanes are addressed, so they never count.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host) || host.includes(":")) return undefined;
  const labels = host.split(".").filter((label) => label.length > 0);
  if (labels.length <= 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return labels.slice(-3).join(".");
  }
  return lastTwo;
}

function stringifyArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  return typeof args === "string" ? args : JSON.stringify(args) ?? "";
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function ownValue(object: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
}

function plainObjectValue(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? value as Record<string, unknown>
    : undefined;
}

function isSuccessfulOrchestrationScriptEnvelope(content: unknown): boolean {
  const envelope = plainObjectValue(content);
  if (envelope === undefined) return false;
  const counts = plainObjectValue(ownValue(envelope, "counts"));
  if (counts === undefined) return false;
  const runId = ownValue(envelope, "runId");
  const attempt = ownValue(envelope, "attempt");
  if (
    ownValue(envelope, "protocol") !== "omega-orchestration-script-run/v0" ||
    ownValue(envelope, "communicationBoundary") !== "untrusted-inter-agent-artifact" ||
    ownValue(envelope, "ok") !== true ||
    ownValue(envelope, "status") !== "done" ||
    typeof runId !== "string" || !regExpTest(/^osr-[a-z2-7]{16}$/u, runId) ||
    typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1
  ) {
    return false;
  }
  return ["requested", "launched", "replayed", "succeeded", "failed", "running", "queued"]
    .every((key) => Object.is(ownValue(counts, key), 0));
}

function spreadsheetRequest(value: unknown): SpreadsheetRequest | undefined {
  let body = objectValue(value);
  if (body === undefined && typeof value === "string") {
    try {
      body = objectValue(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  const path = typeof body?.path === "string" && body.path.length > 0 ? body.path : undefined;
  const row = body?.row === undefined ? 1 : body.row;
  const rowOffset = body?.rowOffset === undefined ? 0 : body.rowOffset;
  const sheetIndex = body?.sheetIndex;
  const sheet = body?.sheet;
  if (
    path === undefined ||
    typeof row !== "number" || !Number.isSafeInteger(row) || row < 1 ||
    typeof rowOffset !== "number" || !Number.isSafeInteger(rowOffset) || rowOffset < 0 ||
    (sheetIndex !== undefined && (
      typeof sheetIndex !== "number" || !Number.isSafeInteger(sheetIndex) || sheetIndex < 1
    )) ||
    (sheet !== undefined && typeof sheet !== "string")
  ) {
    return undefined;
  }
  return {
    path,
    row,
    rowOffset,
    ...(typeof sheetIndex === "number" ? { sheetIndex } : {}),
    ...(typeof sheet === "string" && sheet.length > 0 ? { sheet } : {}),
  };
}

function parsedArgsObject(value: unknown): Record<string, unknown> | undefined {
  const direct = objectValue(value);
  if (direct !== undefined) return direct;
  if (typeof value !== "string") return undefined;
  try {
    return objectValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

/** Only URL fields that the named retrieval tool actually navigates may nominate a source. */
function retrievalTargetUrl(name: string, args: unknown): string | undefined {
  const root = parsedArgsObject(args);
  if (root === undefined) return undefined;
  const candidate = name === "browser_read_record"
    ? root.href
    : ["browser_open", "fetch_url", "web_fetch", "web_fetch_many"].includes(name)
      ? root.url
      : undefined;
  if (typeof candidate !== "string") return undefined;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function browserInjectedValues(name: string, args: unknown): readonly string[] {
  if (!BROWSER_INPUT_TOOLS.has(name)) return [];
  const root = parsedArgsObject(args);
  if (root === undefined) return [];
  const values = new Set<string>();
  const visit = (value: unknown, key?: string): void => {
    if (typeof value === "string") {
      if (key === "text" || key === "value") {
        const normalized = normalizeResearchText(value);
        // Even a short field value can combine with values injected by other form actions into a
        // spreadsheet identifier rendered by the page. Keep every nonempty tokenized value; the
        // enclosing set remains bounded by the ledger's active-input limit.
        if (normalized.length > 0) values.add(normalized);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const member of value) visit(member, key);
      return;
    }
    const object = objectValue(value);
    if (object === undefined) return;
    for (const [memberKey, member] of Object.entries(object)) visit(member, memberKey);
  };
  visit(root);
  return [...values];
}

function browserResultUrl(value: unknown): string | undefined {
  const body = objectValue(value);
  const page = objectValue(body?.page);
  const snapshot = objectValue(body?.snapshot);
  const candidates = [body?.url, body?.href, body?.pageUrl, page?.url, snapshot?.url];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
    } catch {
      // Continue to the next explicit URL field; page text and arbitrary links are not candidates.
    }
  }
  return undefined;
}

function canonicalBrowserUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return undefined;
  }
}

/** URL query values and recognized search-path payloads are request text, not source evidence. */
function urlRequestInputValues(value: string): readonly string[] {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return [];
  }
  const values = new Set<string>();
  for (const rawValue of parsed.searchParams.values()) {
    const normalized = normalizeResearchText(rawValue);
    if (normalized.length > 0) values.add(normalized);
  }
  const addSearchRoutePayload = (route: string): void => {
    const pathMatch = /(?:^|\/)(?:find|results?|search)(?:[/?#](.*))?$/iu.exec(route);
    if (pathMatch?.[1] === undefined) return;
    let pathValue = pathMatch[1];
    try { pathValue = decodeURIComponent(pathValue); } catch { /* retain the bounded URL text */ }
    const normalized = normalizeResearchText(pathValue);
    if (normalized.length > 0) values.add(normalized);
  };
  addSearchRoutePayload(parsed.pathname);
  addSearchRoutePayload(parsed.hash.slice(1));
  return [...values];
}

function resultObject(value: unknown): Record<string, unknown> | undefined {
  const direct = objectValue(value);
  if (direct !== undefined) return direct;
  if (typeof value !== "string") return undefined;
  try {
    return objectValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function sourceStringLeaves(value: unknown, output: string[] = [], depth = 0): readonly string[] {
  if (output.length >= MAX_STRUCTURED_ROWS || depth > 8) return output;
  if (typeof value === "string") {
    if (value.trim().length > 0) output.push(value);
    return output;
  }
  if (Array.isArray(value)) {
    for (const member of value) sourceStringLeaves(member, output, depth + 1);
    return output;
  }
  const object = objectValue(value);
  if (object === undefined) return output;
  for (const member of Object.values(object)) sourceStringLeaves(member, output, depth + 1);
  return output;
}

/**
 * Project only provider-authored page content. Request echoes, URLs, selectors, filters, rowQuery
 * predicates, artifact paths, and other metadata can contain spreadsheet identifiers without
 * proving that the opened source contained them.
 */
type SourceContentUnit = readonly string[];

function sourceContentProjection(name: string, value: unknown): readonly SourceContentUnit[] {
  if (typeof value === "string" && resultObject(value) === undefined) {
    // A DOM query needs its canonical field descriptors to distinguish rendered text from URLs
    // and attributes. An unstructured adapter string cannot supply that provenance.
    return name === "browser_dom_query" ? [] : [[value]];
  }
  const root = resultObject(value);
  if (root === undefined) return [];
  const units: SourceContentUnit[] = [];
  const pushUnit = (member: unknown): void => {
    if (units.length >= MAX_SOURCE_TEXTS) return;
    const strings = sourceStringLeaves(member);
    if (strings.length > 0) units.push(strings);
  };
  const pushMembers = (members: unknown): void => {
    if (!Array.isArray(members)) return;
    for (const member of members) pushUnit(member);
  };
  if (name === "web_fetch") {
    pushUnit(root.title);
    pushUnit(root.text);
    return units;
  }
  if (name === "web_fetch_many") {
    pushMembers(root.results);
    return units;
  }
  if (name === "fetch_url") {
    pushUnit(root.body);
    return units;
  }
  if (name === "browser_dom_query") {
    // DOM-query rows may also contain URL and attribute projections (`href`, `id`, `name`,
    // `role`, `type`, and accessibility metadata). Those are useful selectors, but they are not
    // proof that a spreadsheet identifier appeared in rendered page text. Trust only fields the
    // provider result itself identifies as `source: "text"`, and retain one unit per DOM row.
    if (
      root.protocol !== BROWSER_DOM_QUERY_PROTOCOL ||
      !Array.isArray(root.fields) || root.fields.length === 0 ||
      !Array.isArray(root.rows)
    ) {
      return units;
    }
    const fieldNames = new Set<string>();
    const textFieldNames: string[] = [];
    for (const member of root.fields) {
      const field = objectValue(member);
      if (
        field === undefined || typeof field.name !== "string" || field.name.trim().length === 0 ||
        typeof field.source !== "string" || !BROWSER_DOM_QUERY_SOURCES.has(field.source) ||
        fieldNames.has(field.name)
      ) {
        return units;
      }
      fieldNames.add(field.name);
      if (field.source === "text") textFieldNames.push(field.name);
    }
    if (textFieldNames.length > 0) {
      for (const member of root.rows) {
        const row = objectValue(member);
        if (row === undefined) continue;
        const textValues: string[] = [];
        let validRow = true;
        for (const fieldName of textFieldNames) {
          const projected = row[fieldName];
          if (!Object.prototype.hasOwnProperty.call(row, fieldName) || !Array.isArray(projected)) {
            validRow = false;
            break;
          }
          for (const text of projected) {
            if (typeof text !== "string") {
              validRow = false;
              break;
            }
            if (text.trim().length > 0) textValues.push(text);
          }
          if (!validRow) break;
        }
        if (validRow) pushUnit(textValues);
      }
    }
    return units;
  }
  if (name === "browser_table_aggregate") {
    pushMembers(root.groups);
    pushMembers(objectValue(root.rowQuery)?.rows);
    return units;
  }
  if (name === "browser_read_record") {
    pushUnit(root.title);
    pushUnit(root.fields);
    pushUnit(root.record);
    pushUnit(root.values);
    return units;
  }
  if (name === "browser_links") {
    pushUnit(root.title);
    if (Array.isArray(root.links)) {
      for (const member of root.links) {
        const link = objectValue(member);
        if (link !== undefined) pushUnit([link.label, link.text, link.title]);
      }
    }
    return units;
  }
  if (["browser_navigate", "browser_open", "browser_snapshot"].includes(name)) {
    pushUnit(root.title);
    pushUnit(root.text);
    pushUnit(root.textPreview);
    pushUnit(root.accessibilitySnapshot);
    const visibleTables = objectValue(root.visibleTables);
    if (Array.isArray(visibleTables?.items)) {
      for (const member of visibleTables.items) {
        const table = objectValue(member);
        if (table === undefined) continue;
        pushUnit(table.label);
        pushUnit(table.headers);
        pushMembers(table.rows);
      }
    }
    return units;
  }
  return [];
}

function normalizeResearchText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

/** Reverse the extractor's bounded TSV escaping for the values line only. */
function unescapeSpreadsheetValue(value: string): string {
  return value.replace(/\\(?:t|r|n|\\|u[0-9a-fA-F]{4})/gu, (escape) => {
    if (escape === "\\t") return "\t";
    if (escape === "\\r") return "\r";
    if (escape === "\\n") return "\n";
    if (escape === "\\\\") return "\\";
    return String.fromCodePoint(Number.parseInt(escape.slice(2), 16));
  });
}

function spreadsheetRowValues(text: string): readonly string[] {
  const valuesLine = text.split("\n", 1)[0] ?? "";
  if (!valuesLine.startsWith("values\t")) return [];
  return valuesLine.slice("values\t".length).split("\t").map(unescapeSpreadsheetValue);
}

function isLikelyHeaderRow(values: readonly string[]): boolean {
  const normalized = values.map(normalizeResearchText).filter((value) => value.length > 0);
  return normalized.length > 0 && normalized.every((value) => {
    const tokens = value.split(" ");
    return tokens.length <= 3 && tokens.every((token) => HEADER_LABEL_TOKENS.has(token));
  });
}

function rowResearchAnchor(values: readonly string[]): string | undefined {
  return values
    .map(normalizeResearchText)
    .find((value) => (
      value.length >= 4 &&
      /\p{L}/u.test(value) &&
      !isLikelyHeaderRow([value])
    ));
}

function normalizedPhraseAppears(source: string, phrase: string): boolean {
  return source === phrase ||
    source.startsWith(`${phrase} `) ||
    source.endsWith(` ${phrase}`) ||
    source.includes(` ${phrase} `);
}

/** True when every phrase token could have come from currently active browser action inputs. */
function normalizedPhraseComposedOfInputs(
  phrase: string,
  browserInputEchoes: readonly string[],
): boolean {
  const phraseTokens = phrase.split(" ").filter((token) => token.length > 0);
  if (phraseTokens.length === 0 || browserInputEchoes.length === 0) return false;
  const injectedTokens = new Set(
    browserInputEchoes.flatMap((echo) => echo.split(" ").filter((token) => token.length > 0)),
  );
  return phraseTokens.every((token) => injectedTokens.has(token));
}

/**
 * Conservative signal that the final line is a row-aligned list. This lets the gate distinguish
 * "three guessed answers" from an actual three-item projection without reading any item values.
 */
function listAnswerCardinality(answer: string): number | undefined {
  const line = answer.trim().split(/\r?\n/u).filter((value) => value.trim().length > 0).at(-1)?.trim();
  if (line === undefined) return undefined;
  const prefixedBody = line.replace(/^FINAL\s+ANSWER\s*:\s*/iu, "").trim();
  const body = prefixedBody.startsWith("[") && prefixedBody.endsWith("]")
    ? prefixedBody.slice(1, -1).trim()
    : prefixedBody;
  const items: string[] = [];
  const nesting: string[] = [];
  let itemStart = 0;
  let quote: "\"" | "'" | undefined;
  let escaped = false;
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]!;
    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        if (body[index + 1] === quote) index += 1;
        else quote = undefined;
      }
      continue;
    }
    if (character === "\"" || (character === "'" && body.slice(itemStart, index).trim().length === 0)) {
      quote = character;
      continue;
    }
    if (character === "(" || character === "[" || character === "{") {
      nesting.push(character);
      continue;
    }
    if (character === ")" || character === "]" || character === "}") {
      const expected = character === ")" ? "(" : character === "]" ? "[" : "{";
      if (nesting.pop() !== expected) return undefined;
      continue;
    }
    if (character === "," && nesting.length === 0) {
      items.push(body.slice(itemStart, index).trim());
      itemStart = index + 1;
    }
  }
  if (quote !== undefined || nesting.length > 0 || items.length === 0) return undefined;
  items.push(body.slice(itemStart).trim());
  if (items.length < 2 || items.length > MAX_STRUCTURED_ROWS || items.some((value) => value.length === 0)) {
    return undefined;
  }
  return items.length;
}

function completedStructuredRow(row: StructuredRowAccumulator): string | undefined {
  if (row.totalChars === undefined || row.totalChars > MAX_STRUCTURED_ROW_CHARS) return undefined;
  const fragments = [...row.fragments.values()].sort((left, right) => left.offset - right.offset);
  let offset = 0;
  let text = "";
  for (const fragment of fragments) {
    if (fragment.offset !== offset) return undefined;
    text += fragment.text;
    offset += fragment.text.length;
  }
  return offset === row.totalChars ? text : undefined;
}

function structuredRowRef(row: StructuredRowAccumulator): string {
  return `sheet ${row.sheetIndex}, row ${row.row}`;
}

export function createEvidenceLedger(): EvidenceLedger {
  let researchCalls = 0;
  let internetResearchCalls = 0;
  let receipts = 0;
  let computeObserved = false;
  let truncated = false;
  let currentBrowserOrigin: string | undefined;
  let currentBrowserUrl: string | undefined;
  let currentBrowserPageTainted = false;
  const origins = new Map<string, number>();
  const pending = new Map<string, PendingCall>();
  const seenCalls = new Map<string, true>();
  const successfulSourceTexts = new Map<string, SuccessfulSourceText>();
  const currentBrowserInputEchoes = new Set<string>();
  const structuredRows = new Map<string, StructuredRowAccumulator>();
  const completedSheets = new Set<string>();
  const spreadsheetContinuations = new Map<string, { readonly row: number; readonly rowOffset: number }>();

  const recordOrigin = (origin: string): void => {
    const seen = origins.get(origin);
    if (seen !== undefined) {
      origins.set(origin, seen + 1);
      return;
    }
    if (origins.size >= MAX_ORIGINS) {
      truncated = true;
      return;
    }
    origins.set(origin, 1);
  };

  const recordSourceText = (
    value: unknown,
    inputEchoes: readonly string[] = [],
    browserPageTainted = false,
  ): void => {
    const text = textStart(normalizeResearchText(stringifyArgs(value)), MAX_SOURCE_TEXT_CHARS);
    const echoes = [...inputEchoes].sort();
    const key = `${text}\u0000${browserPageTainted ? "tainted" : "clean"}\u0000${echoes.join("\u0000")}`;
    if (text.length === 0 || successfulSourceTexts.has(key)) return;
    if (successfulSourceTexts.size >= MAX_SOURCE_TEXTS) {
      truncated = true;
      return;
    }
    successfulSourceTexts.set(key, { text, inputEchoes: echoes, browserPageTainted });
  };

  const recordSpreadsheetResult = (content: unknown, request: SpreadsheetRequest | undefined): void => {
    const body = objectValue(content);
    const workbook = typeof body?.path === "string" ? body.path : undefined;
    const selectedSheet = objectValue(body?.selectedSheet);
    const sheetIndex = typeof selectedSheet?.index === "number" && Number.isInteger(selectedSheet.index)
      ? selectedSheet.index
      : undefined;
    const sheetName = typeof selectedSheet?.name === "string" ? selectedSheet.name : undefined;
    if (
      body === undefined || workbook === undefined || sheetIndex === undefined || !Array.isArray(body.rows) ||
      request === undefined || request.path !== workbook ||
      (request.sheetIndex !== undefined && request.sheetIndex !== sheetIndex) ||
      (request.sheet !== undefined && request.sheet !== sheetName)
    ) {
      return;
    }
    const sheetKey = `${workbook}\u0000${sheetIndex}`;
    const expected = spreadsheetContinuations.get(sheetKey);
    const startsAtBeginning = request.row === 1 && request.rowOffset === 0;
    const continuesExactly = expected !== undefined &&
      request.row === expected.row && request.rowOffset === expected.rowOffset;
    if (!startsAtBeginning && !continuesExactly) {
      spreadsheetContinuations.delete(sheetKey);
      completedSheets.delete(sheetKey);
      return;
    }
    if (startsAtBeginning) {
      spreadsheetContinuations.delete(sheetKey);
      completedSheets.delete(sheetKey);
    }
    for (const value of body.rows) {
      const item = objectValue(value);
      const row = item?.row;
      const text = item?.text;
      const offset = item?.startOffset;
      const totalChars = item?.totalChars;
      if (
        typeof row !== "number" || !Number.isInteger(row) || row < 1 ||
        typeof text !== "string" ||
        typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 ||
        typeof totalChars !== "number" || !Number.isInteger(totalChars) || totalChars < 0 ||
        offset + text.length > totalChars
      ) {
        continue;
      }
      if (totalChars > MAX_STRUCTURED_ROW_CHARS) {
        truncated = true;
        continue;
      }
      const key = `${workbook}\u0000${sheetIndex}\u0000${row}`;
      let accumulator = structuredRows.get(key);
      if (accumulator === undefined) {
        if (structuredRows.size >= MAX_STRUCTURED_ROWS) {
          truncated = true;
          continue;
        }
        accumulator = { workbook, sheetIndex, row, fragments: new Map() };
        structuredRows.set(key, accumulator);
      }
      if (accumulator.totalChars !== undefined && accumulator.totalChars !== totalChars) {
        truncated = true;
        continue;
      }
      const previous = accumulator.fragments.get(offset);
      if (previous !== undefined && previous.text !== text) {
        truncated = true;
        continue;
      }
      accumulator.totalChars = totalChars;
      accumulator.fragments.set(offset, { offset, text });
    }
    const nextSheetIndex = body.nextSheetIndex;
    const nextRow = body.nextRow;
    const nextRowOffset = body.nextRowOffset;
    if (body.truncated === false) {
      completedSheets.add(sheetKey);
      spreadsheetContinuations.delete(sheetKey);
    } else if (
      typeof nextSheetIndex === "number" && Number.isInteger(nextSheetIndex) && nextSheetIndex > sheetIndex
    ) {
      completedSheets.add(sheetKey);
      spreadsheetContinuations.delete(sheetKey);
    } else if (
      nextSheetIndex === sheetIndex &&
      typeof nextRow === "number" && Number.isSafeInteger(nextRow) && nextRow >= 1 &&
      typeof nextRowOffset === "number" && Number.isSafeInteger(nextRowOffset) && nextRowOffset >= 0
    ) {
      spreadsheetContinuations.set(sheetKey, { row: nextRow, rowOffset: nextRowOffset });
    } else {
      spreadsheetContinuations.delete(sheetKey);
    }
  };

  const structuredCoverage = (): {
    readonly rows: number;
    readonly covered: number;
    readonly uncovered: readonly string[];
    readonly leadingStructureAmbiguous: boolean;
  } => {
    const groups = new Map<string, Array<{ readonly row: StructuredRowAccumulator; readonly text: string }>>();
    for (const row of structuredRows.values()) {
      if (!completedSheets.has(`${row.workbook}\u0000${row.sheetIndex}`)) continue;
      const text = completedStructuredRow(row);
      if (text === undefined) continue;
      const key = `${row.workbook}\u0000${row.sheetIndex}`;
      const members = groups.get(key) ?? [];
      members.push({ row, text });
      groups.set(key, members);
    }

    const primaryGroups: Array<readonly { readonly row: StructuredRowAccumulator; readonly text: string }[]> = [];
    let leadingStructureAmbiguous = false;
    for (const members of groups.values()) {
      members.sort((left, right) => left.row.row - right.row.row);
      const lexicalHeader = isLikelyHeaderRow(spreadsheetRowValues(members[0]?.text ?? ""));
      const dataMembers = lexicalHeader
        ? members.slice(1)
        : members;
      primaryGroups.push(dataMembers);
      if (!lexicalHeader && members.length >= 2) leadingStructureAmbiguous = true;
    }

    const project = (
      memberGroups: readonly (readonly { readonly row: StructuredRowAccumulator; readonly text: string }[])[],
    ): { readonly rows: number; readonly covered: number; readonly uncovered: readonly string[] } => {
      let rows = 0;
      let covered = 0;
      const uncovered: string[] = [];
      for (const dataMembers of memberGroups) {
        const anchored = dataMembers.flatMap((member) => {
          if (member.text.includes("\nrow\thidden=true")) return [];
          const anchor = rowResearchAnchor(spreadsheetRowValues(member.text));
          return anchor === undefined ? [] : [{ member, anchor }];
        });
        const anchorCounts = new Map<string, number>();
        for (const candidate of anchored) {
          anchorCounts.set(candidate.anchor, (anchorCounts.get(candidate.anchor) ?? 0) + 1);
        }
        for (const { member, anchor } of anchored) {
          // A duplicated or generic anchor cannot identify one physical row conservatively. Exclude
          // it from the mechanical gate instead of manufacturing confidence from an ambiguous match.
          if (anchorCounts.get(anchor) !== 1) continue;
          const rowCovered = [...successfulSourceTexts.values()].some((source) => (
            normalizedPhraseAppears(source.text, anchor) &&
            !source.browserPageTainted &&
            !normalizedPhraseComposedOfInputs(anchor, source.inputEchoes)
          ));
          rows += 1;
          if (rowCovered) covered += 1;
          else uncovered.push(structuredRowRef(member.row));
        }
      }
      return { rows, covered, uncovered };
    };

    const primary = project(primaryGroups);
    return { ...primary, leadingStructureAmbiguous };
  };

  return {
    noteToolCall(call) {
      const name = call.name;
      const isBrowser = BROWSER_TOOL.test(name);
      const isInternet = INTERNET_RESEARCH_TOOLS.has(name);
      const key = call.id ?? name;
      const firstObservation = !seenCalls.has(key);
      if (firstObservation) {
        if (seenCalls.size >= MAX_PENDING_CALLS) {
          const oldest = seenCalls.keys().next().value;
          if (oldest !== undefined) seenCalls.delete(oldest);
          truncated = true;
        }
        seenCalls.set(key, true);
        if (isBrowser || isInternet) researchCalls += 1;
        if (isInternet) internetResearchCalls += 1;
      }
      const argsText = stringifyArgs(call.args);
      if (BROWSER_INPUT_TOOLS.has(name)) currentBrowserPageTainted = true;
      for (const value of browserInjectedValues(name, call.args)) {
        if (currentBrowserInputEchoes.size >= MAX_STRUCTURED_ROWS) {
          truncated = true;
          break;
        }
        currentBrowserInputEchoes.add(value);
      }
      const url = retrievalTargetUrl(name, call.args);
      const originCandidate = url !== undefined ? evidenceOriginKey(url) : undefined;
      const compute = LOCAL_EXEC_TOOLS.has(name) && (LOCAL_COMPUTE_RE.test(argsText) || hasShellArithmeticExpansion(argsText));
      const orchestrationScript = name === ORCHESTRATION_SCRIPT_TOOL && call.id !== undefined;
      const spreadsheet = name === STRUCTURED_SPREADSHEET_TOOL
        ? spreadsheetRequest(call.args)
        : undefined;
      if (originCandidate === undefined && !compute && !orchestrationScript && spreadsheet === undefined) {
        // An id-keyed replacement call that contributes no evidence invalidates its prior pending entry.
        if (call.id !== undefined) pending.delete(key);
        return;
      }
      if (pending.size >= MAX_PENDING_CALLS && !pending.has(key)) {
        // FIFO-evict the oldest pending entry; the ledger stays bounded on pathological turns.
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
        if (pending.size >= MAX_PENDING_CALLS) truncated = true;
      }
      pending.set(key, {
        ...(originCandidate !== undefined ? { originCandidate } : {}),
        ...(url !== undefined ? { urlCandidate: url } : {}),
        ...(url !== undefined ? { requestInputEchoes: urlRequestInputValues(url) } : {}),
        browserNavigation: isBrowser && originCandidate !== undefined,
        compute,
        orchestrationScript,
        ...(spreadsheet !== undefined ? { spreadsheetRequest: spreadsheet } : {}),
      });
    },
    noteToolResult(result) {
      const key = result.id ?? result.name;
      const call = pending.get(key);
      if (call !== undefined) pending.delete(key);
      if (!result.ok) return;
      if (result.name === STRUCTURED_SPREADSHEET_TOOL) {
        recordSpreadsheetResult(result.content, call?.spreadsheetRequest);
      }
      if (
        call?.orchestrationScript === true && result.id !== undefined &&
        result.name === ORCHESTRATION_SCRIPT_TOOL &&
        result.ok === true &&
        isSuccessfulOrchestrationScriptEnvelope(result.content)
      ) {
        computeObserved = true;
      }
      if (call?.compute === true) computeObserved = true;
      const isBrowserResult = BROWSER_TOOL.test(result.name);
      if (!isBrowserResult && !INTERNET_RESEARCH_TOOLS.has(result.name)) return;
      // Search results are discovery only. URLs in the query or result metadata never prove that a
      // source page was opened, so they cannot create receipts or origins.
      if (result.name === "web_search") return;
      // Browser adapters may navigate by an opaque search-result reference rather than carrying a
      // URL in the call arguments. Successful browser page content is still opened-source content
      // for row coverage; origin diversity remains conservative and is accounted separately below.
      // `web_search` snippets never enter this path.
      // Clear typed-value taint only after a PROVEN transition to a different non-search page. A
      // same-page snapshot or a search-results URL may echo the query and cannot self-certify it.
      const observedResultUrl = browserResultUrl(result.content);
      const observedBrowserUrl = isBrowserResult
        ? observedResultUrl ?? call?.urlCandidate
        : undefined;
      const canonicalObservedBrowserUrl = observedBrowserUrl === undefined
        ? undefined
        : canonicalBrowserUrl(observedBrowserUrl);
      const requestInputs = observedBrowserUrl === undefined
        ? []
        : urlRequestInputValues(observedBrowserUrl);
      const browserUrlChanged = canonicalObservedBrowserUrl !== undefined &&
        canonicalObservedBrowserUrl !== currentBrowserUrl;
      const observedBrowserOrigin = observedBrowserUrl === undefined
        ? undefined
        : evidenceOriginKey(observedBrowserUrl);
      const crossSiteClick = result.name === "browser_click" &&
        currentBrowserOrigin !== undefined && observedBrowserOrigin !== undefined &&
        currentBrowserOrigin !== observedBrowserOrigin;
      const provenSourceTransition = browserUrlChanged && requestInputs.length === 0 && (
        BROWSER_EXPLICIT_NAVIGATION_TOOLS.has(result.name) || crossSiteClick
      );
      if (provenSourceTransition) {
        currentBrowserInputEchoes.clear();
        currentBrowserPageTainted = false;
      }
      // History navigation can restore form state and request echoes from BFCache. Without a full
      // per-entry provenance graph, its returned content stays tainted until a later proven open.
      if (result.name === "browser_navigate") currentBrowserPageTainted = true;
      for (const value of requestInputs) {
        if (currentBrowserInputEchoes.size >= MAX_STRUCTURED_ROWS) {
          truncated = true;
          break;
        }
        currentBrowserInputEchoes.add(value);
      }
      if (canonicalObservedBrowserUrl !== undefined) currentBrowserUrl = canonicalObservedBrowserUrl;
      if (BROWSER_SOURCE_TEXT_TOOLS.has(result.name)) {
        for (const unit of sourceContentProjection(result.name, result.content)) {
          recordSourceText(unit, [...currentBrowserInputEchoes], currentBrowserPageTainted);
        }
      }
      const observedOrigin = observedResultUrl === undefined ? undefined : evidenceOriginKey(observedResultUrl);
      // A provider-reported final URL is authoritative even when it is not an admissible open-web
      // origin (for example localhost or a bare IP). Never launder that destination through the
      // public requested/shortener origin; fall back only when no final URL was reported.
      const origin = observedResultUrl !== undefined
        ? observedOrigin
        : call?.originCandidate ?? (isBrowserResult ? currentBrowserOrigin : undefined);
      // Successful action results may move the current page, but click/type/fill/select/wait are not
      // themselves opened-source receipts. A later read/open result must observe the page content.
      if (isBrowserResult && observedBrowserUrl !== undefined) {
        currentBrowserOrigin = observedResultUrl !== undefined
          ? observedOrigin
          : call?.originCandidate ?? currentBrowserOrigin;
      } else if (call?.browserNavigation === true && origin !== undefined) {
        currentBrowserOrigin = origin;
      }
      if (isBrowserResult && !BROWSER_SOURCE_TEXT_TOOLS.has(result.name)) return;
      if (origin === undefined) return;
      recordOrigin(origin);
      receipts += 1;
      if (!isBrowserResult) {
        const finalUrlInputs = observedResultUrl === undefined ? [] : urlRequestInputValues(observedResultUrl);
        const requestEchoes = [...new Set([...(call?.requestInputEchoes ?? []), ...finalUrlInputs])];
        for (const unit of sourceContentProjection(result.name, result.content)) {
          recordSourceText(unit, requestEchoes);
        }
      }
    },
    noteArtifactBackedComputeObserved() {
      computeObserved = true;
    },
    noteArtifactBackedCompute() {
      computeObserved = true;
    },
    hasSourceQuote(quote: string): boolean {
      const normalized = normalizeResearchText(quote);
      if (normalized.length < MIN_SOURCE_QUOTE_CHARS) return false;
      return [...successfulSourceTexts.values()].some((source) => (
        !source.browserPageTainted &&
        normalizedPhraseAppears(source.text, normalized) &&
        !normalizedPhraseComposedOfInputs(normalized, source.inputEchoes)
      ));
    },
    snapshot(): EvidenceLedgerSnapshot {
      const coverage = structuredCoverage();
      return {
        protocol: OMEGA_EVIDENCE_LEDGER_PROTOCOL,
        researchCalls,
        internetResearchCalls,
        receipts,
        origins: [...origins.keys()],
        distinctOrigins: origins.size,
        computeObserved,
        certifiedRecomputeEvidence: false,
        recomputeEvidence: false,
        structuredSpreadsheetRows: coverage.rows,
        structuredRowsCoveredBySources: coverage.covered,
        structuredRowsUncovered: coverage.uncovered,
        structuredLeadingStructureAmbiguous: coverage.leadingStructureAmbiguous,
        truncated,
      };
    },
    get truncated() {
      return truncated;
    },
  };
}

export interface SourceDiversityGateResult {
  /**
   * True when this was a web-research turn (a real page origin was read, or an internet-research
   * tool ran) whose answer still rests on fewer than two distinct origins with no independent
   * confirmation. Pure coding turns and local-app browser turns never qualify.
   */
  readonly singleSource: boolean;
  /** The observed web origins (empty when no page was ever opened successfully). */
  readonly origins: readonly string[];
  readonly researchCalls: number;
  readonly computeObserved: boolean;
  readonly certifiedRecomputeEvidence: boolean;
  /** @deprecated Alias for `certifiedRecomputeEvidence`. */
  readonly recomputeEvidence: boolean;
}

/**
 * Check a draft final answer against the ledger. Pure accounting — when the ledger overflowed or
 * the answer is empty, the gate reports nothing rather than guess.
 */
export function sourceDiversityGate(
  ledger: EvidenceLedger,
  answer: string
): SourceDiversityGateResult {
  const snap = ledger.snapshot();
  const singleSource =
    !snap.truncated &&
    answer.trim().length > 0 &&
    !snap.certifiedRecomputeEvidence &&
    snap.distinctOrigins < 2 &&
    (snap.distinctOrigins >= 1 || snap.internetResearchCalls > 0);
  return {
    singleSource,
    origins: snap.origins,
    researchCalls: snap.researchCalls,
    computeObserved: snap.computeObserved,
    certifiedRecomputeEvidence: snap.certifiedRecomputeEvidence,
    recomputeEvidence: snap.certifiedRecomputeEvidence,
  };
}

export interface StructuredRowEvidenceGateResult {
  /** True only for a completed multi-row spreadsheet extraction followed by incomplete web research. */
  readonly requiresAudit: boolean;
  /** True when an observable list has the wrong number of output slots for the data rows. */
  readonly requiresMappingAudit: boolean;
  /** Count of comma-delimited output slots on the final line, when mechanically observable. */
  readonly answerCardinality?: number;
  readonly rowCount: number;
  readonly coveredRows: number;
  /** Physical row references only; cell values and expected answers never enter the gate result. */
  readonly uncoveredRows: readonly string[];
}

/**
 * Check whether a spreadsheet-backed web-enrichment answer researched every populated data row by
 * that row's own identifying text. This is deliberately task-agnostic: no prompt, task id, answer,
 * benchmark, or source domain participates in the decision.
 */
export function structuredRowEvidenceGate(
  ledger: EvidenceLedger,
  answer: string,
): StructuredRowEvidenceGateResult {
  const snap = ledger.snapshot();
  const webResearchObserved = snap.internetResearchCalls > 0 || snap.distinctOrigins > 0;
  const answerCardinality = listAnswerCardinality(answer);
  // Without extractor metadata, an N-1 list could mean either "header excluded" or "first data row
  // dropped". Do not let the draft validate its own row count; fail silent on that one ambiguity.
  const leadingRowCardinalityAmbiguous =
    answerCardinality !== undefined
    && snap.structuredLeadingStructureAmbiguous
    && answerCardinality === snap.structuredSpreadsheetRows - 1;
  const rowAlignedAnswer = answerCardinality === snap.structuredSpreadsheetRows;
  const requiresMappingAudit =
    !snap.truncated &&
    answer.trim().length > 0 &&
    webResearchObserved &&
    snap.structuredSpreadsheetRows >= 2 &&
    answerCardinality !== undefined &&
    answerCardinality !== snap.structuredSpreadsheetRows &&
    !leadingRowCardinalityAmbiguous;
  const requiresAudit =
    !snap.truncated &&
    answer.trim().length > 0 &&
    webResearchObserved &&
    snap.structuredSpreadsheetRows >= 2 &&
    !leadingRowCardinalityAmbiguous &&
    (snap.structuredRowsCoveredBySources > 0 || rowAlignedAnswer) &&
    snap.structuredRowsUncovered.length > 0;
  return {
    requiresAudit,
    requiresMappingAudit,
    ...(answerCardinality !== undefined ? { answerCardinality } : {}),
    rowCount: snap.structuredSpreadsheetRows,
    coveredRows: snap.structuredRowsCoveredBySources,
    uncoveredRows: snap.structuredRowsUncovered,
  };
}

/** A tools-optional correction that checks row-to-output binding without reading item values. */
export function structuredRowMappingRevisionInstruction(
  gate: StructuredRowEvidenceGateResult,
): string {
  return [
    "[structured-row mapping check] Do NOT finalize this draft yet.",
    `Build a private row ledger for all ${gate.rowCount} populated spreadsheet rows in physical order: row identifier, supporting source, and that row's derived output.`,
    `Return exactly ${gate.rowCount} comma-separated output slots in physical row order, one for each populated row.`,
    "A repeated output is valid only when separate row-specific evidence explicitly supports the same mapping; never copy a neighboring row's output to fill a gap.",
    "If the evidence already in context cannot support a row, put the literal word unresolved in that row's slot instead of dropping the slot or guessing.",
    "Respond with the complete corrected final answer only, in the original requested final-answer format; do not return audit notes or explanation.",
  ].join(" ");
}

/** Operator-visible receipt for the single row-to-output mapping audit. */
export function structuredRowMappingAuditReceipt(gate: StructuredRowEvidenceGateResult): string {
  const observed = gate.answerCardinality ?? "an unknown number of";
  return (
    `Structured row mapping: the draft has ${observed} output slots for ${gate.rowCount} populated rows. ` +
    "Requesting one row-to-output integrity audit before finalizing."
  );
}

/** Post-bounce label when the model did not repair an observable row/output cardinality mismatch. */
export function structuredRowMappingUnresolvedReceipt(gate: StructuredRowEvidenceGateResult): string {
  const observed = gate.answerCardinality ?? "an unknown number of";
  return (
    `Structured row mapping warning: the revised answer still has ${observed} output slots for ` +
    `${gate.rowCount} populated rows; the row-to-output mapping remains unresolved.`
  );
}

/**
 * Add a row-to-output integrity check to an already-required no-more-tools finalization pass.
 * This is payload-free: it names only physical row references and aggregate coverage counts.
 */
export function structuredRowDeadlineAuditInstruction(
  snapshot: EvidenceLedgerSnapshot,
): string | undefined {
  if (
    snapshot.truncated
    || snapshot.structuredSpreadsheetRows < 2
    || snapshot.internetResearchCalls < 1
    // Without a draft answer or explicit XLSX metadata, forcing a row count could mistake a header
    // for data. Defer rather than manufacture a false obligation at the retrieval deadline.
    || snapshot.structuredLeadingStructureAmbiguous
  ) {
    return undefined;
  }
  const unresolved = snapshot.structuredRowsUncovered;
  return [
    "[structured-row deadline audit] Tool gathering is closed; use only evidence already in context.",
    `Build a private row ledger for all ${snapshot.structuredSpreadsheetRows} populated spreadsheet rows in physical order: row identifier, supporting source, and that row's derived output.`,
    "Verify exactly one ledger entry and one output position per populated row before projecting the final list.",
    "A repeated output is valid only when separate row-specific evidence explicitly supports the same mapping; never copy a neighboring row's output to fill a gap.",
    unresolved.length > 0
      ? `${unresolved.length} row-specific source checks remain mechanically unresolved (${summarizeStructuredRows(unresolved)}); label any unsupported row unresolved instead of guessing.`
      : "Every row identifier appeared in opened-source content, but re-check each row-to-output mapping independently before finalizing.",
  ].join(" ");
}

export interface StructuredRowRetrievalProgress {
  /** The latest opened source increased mechanical row-identifier coverage. */
  readonly coverageAdvanced: boolean;
  /** Every uniquely identifiable data row has appeared in opened-source content. */
  readonly complete: boolean;
  /** Remaining admission slots are at or below one per mechanically uncovered row. */
  readonly toolBudgetTight: boolean;
  readonly modelInstruction: string;
  readonly visibleReceipt: string;
}

/**
 * Build a value-free progress advisory after one successful opened-source receipt. Identifier
 * coverage is deliberately labeled mechanical: it guides retrieval allocation but never certifies
 * source quality, the derived value, or row-to-output mapping correctness.
 */
export function structuredRowRetrievalProgress(
  before: EvidenceLedgerSnapshot,
  after: EvidenceLedgerSnapshot,
  options: {
    readonly allowZeroProgress: boolean;
    readonly remainingToolCalls?: number;
  },
): StructuredRowRetrievalProgress | undefined {
  if (
    after.truncated
    || after.structuredSpreadsheetRows < 2
    || after.internetResearchCalls < 1
    || after.structuredLeadingStructureAmbiguous
    || after.receipts <= before.receipts
  ) {
    return undefined;
  }
  const delta = Math.max(
    0,
    after.structuredRowsCoveredBySources - before.structuredRowsCoveredBySources,
  );
  if (delta === 0 && !options.allowZeroProgress) return undefined;

  const complete = after.structuredRowsUncovered.length === 0
    && after.structuredRowsCoveredBySources === after.structuredSpreadsheetRows;
  const remaining = options.remainingToolCalls;
  const toolBudgetTight = !complete
    && typeof remaining === "number"
    && Number.isSafeInteger(remaining)
    && remaining >= 0
    && remaining <= after.structuredRowsUncovered.length;
  const coverage = `${after.structuredRowsCoveredBySources} of ${after.structuredSpreadsheetRows}`;
  const uncovered = summarizeStructuredRows(after.structuredRowsUncovered);
  const progressLine = delta > 0
    ? `The latest opened source added ${delta} mechanically covered row${delta === 1 ? "" : "s"}; ${coverage} rows are now covered.`
    : `The latest opened source added no new mechanically covered row; coverage remains ${coverage}.`;
  const nextLine = complete
    ? "All uniquely identifiable rows have appeared in opened-source content. Stop redundant identifier discovery; audit whether each required value and row mapping is supported. Search again only for a concrete missing value or source-quality need."
    : `Rows still lacking identifier-level opened-source coverage: ${uncovered}. Reuse unread candidates or make only the missing row-specific checks.`;
  const budgetLine = toolBudgetTight
    ? `Only ${remaining} new shared tool-call admission slot${remaining === 1 ? " remains" : "s remain"}; some already-admitted calls may still be in flight, and this is at or below one new call per mechanically uncovered row. Wait for pending results, avoid reformulation, and label any row still unsupported afterward as unresolved.`
    : undefined;
  return {
    coverageAdvanced: delta > 0,
    complete,
    toolBudgetTight,
    modelInstruction: [
      "[structured-row retrieval progress]",
      progressLine,
      nextLine,
      ...(budgetLine === undefined ? [] : [budgetLine]),
      "This identifier coverage is a conservative retrieval-allocation signal, not proof that a source is authoritative or that any derived output is correct.",
    ].join(" "),
    visibleReceipt: [
      `Structured row retrieval: ${coverage} row identifiers covered; latest opened source added ${delta}.`,
      ...(complete ? ["Identifier discovery is mechanically complete."] : []),
      ...(toolBudgetTight ? ["Remaining tool budget is tight relative to uncovered rows."] : []),
    ].join(" "),
  };
}

function summarizeStructuredRows(rows: readonly string[]): string {
  const visible = rows.slice(0, 12);
  const remainder = rows.length - visible.length;
  return `${visible.join("; ")}${remainder > 0 ? `; and ${remainder} more` : ""}`;
}

/** The model-facing correction for incomplete per-row spreadsheet research. */
export function structuredRowEvidenceRevisionInstruction(gate: StructuredRowEvidenceGateResult): string {
  return [
    "[structured-row evidence check] Do NOT finalize yet.",
    `The completed spreadsheet extraction exposed ${gate.rowCount} populated data rows, but only ${gate.coveredRows} had an opened source whose content included that row's own identifying text.`,
    `Audit the uncovered physical rows independently (${summarizeStructuredRows(gate.uncoveredRows)}).`,
    "First reuse or batch content already opened when it explicitly names multiple row identifiers. For each row still unresolved, use at most one targeted query-and-open sequence with that row's exact identifying value, then derive only that row's mapping from that evidence.",
    "Preserve spreadsheet row order and answer cardinality. Do not infer an unresolved row from a neighboring row, a different table entry, or a search snippet.",
    "If a row cannot be supported in the remaining tool budget, label that row unresolved instead of guessing, then finalize in the exact requested format.",
  ].join(" ");
}

/** Operator-visible receipt for the one bounded row-audit continuation. */
export function structuredRowEvidenceGateReceipt(gate: StructuredRowEvidenceGateResult): string {
  return (
    `Structured row evidence: ${gate.coveredRows} of ${gate.rowCount} populated spreadsheet rows ` +
    "had row-specific opened-source evidence. Requesting one bounded row-by-row audit before finalizing."
  );
}

/** Post-bounce label when row-specific coverage remains incomplete. */
export function structuredRowEvidenceUnresolvedReceipt(gate: StructuredRowEvidenceGateResult): string {
  return (
    `Structured row evidence warning: ${gate.uncoveredRows.length} of ${gate.rowCount} populated rows ` +
    `still lack row-specific opened-source evidence (${summarizeStructuredRows(gate.uncoveredRows)}); unresolved rows must not be guessed.`
  );
}

/** The model-facing correction for a single-source finalize attempt (the bounce payload). */
export function sourceDiversityRevisionInstruction(gate: SourceDiversityGateResult): string {
  const basis =
    gate.origins.length === 1
      ? "every page you actually opened this turn came from one source origin"
      : "no source page was successfully opened this turn, so the answer rests on search snippets or memory alone";
  return [
    "[source-diversity check] Do NOT finalize yet.",
    `Your answer is not independently supported: ${basis}; ordinary computation cannot certify itself.`,
    "Make at most one targeted attempt to confirm the specific fact on an independent source. Reuse an already-open source when it provides the needed confirmation.",
    "If the two checks disagree, resolve the discrepancy before answering — never commit the first value you found.",
    "If the existing source is authoritative, or no independent source is reachable within that one attempt, state the single-source limitation and finalize in the exact required response format without further retrieval.",
  ].join(" ");
}

/** The operator-visible receipt emitted when the gate bounces a finalize attempt. */
export function sourceDiversityGateReceipt(gate: SourceDiversityGateResult): string {
  const basis =
    gate.origins.length === 1
      ? "one successfully opened source origin"
      : "no successfully opened source page";
  return (
    `Source diversity: this turn's evidence rests on ${basis} with no independent confirmation. ` +
    "Requesting one bounded confirmation check before finalizing."
  );
}

/** Post-bounce label when the revised answer is STILL single-source (advisory escalation rung). */
export function sourceDiversityUnresolvedReceipt(gate: SourceDiversityGateResult): string {
  const basis =
    gate.origins.length === 1
      ? "one successfully opened source origin"
      : "no successfully opened source page";
  return (
    `Source diversity warning: the final answer still rests on ${basis}, ` +
    "with no second independent source; ordinary computation does not provide independent confirmation."
  );
}
import { textStart } from "./society-text-cut.js";
