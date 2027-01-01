/**
 * Tool-card display helpers (Phase UX-CRAFT, UXC-1). Pure, no Ink — turns the RAW runtime tool name
 * (e.g. `file_write`, `terminal_exec`, `playwright_browser_click`) into a human label the way the
 * leading terminal agents present actions (`Write`, `Shell`, `Search`), so a tool card reads like a
 * product, not a raw agent dump. The raw name stays the tool's identity everywhere else; only the
 * DISPLAY is humanized here.
 *
 * Grounded in the real names the chat runtime emits to `onTool` (core personal/baseline tools + the
 * chat tool-runtime + MCP-bridged `server_tool` names). Any UNMAPPED name still cleans up via
 * `titleizeToolName` (de-underscore + Title Case) — never bare `snake_case`.
 */
import { partHiddenFirst } from "../terminal-text-sanitizer.js";

/** Canonical runtime tool name → human label. Aliases collapse to the same verb (Read/Write/Edit/…). */
const TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  // read
  file_read: "Read",
  read_file: "Read",
  cat: "Read",
  // write (create/overwrite)
  file_write: "Write",
  write_file: "Write",
  create_file: "Write",
  // edit (in-place change)
  file_edit: "Edit",
  edit_file: "Edit",
  str_replace: "Edit",
  apply_patch: "Edit",
  patch: "Edit",
  // delete
  file_delete: "Delete",
  delete_file: "Delete",
  rm: "Delete",
  // list a directory
  file_list: "List",
  list_files: "List",
  ls: "List",
  // find by name / glob
  file_search: "Search",
  find_files: "Find",
  glob: "Find",
  // search file contents
  grep: "Grep",
  search_files: "Grep",
  ripgrep: "Grep",
  // shell
  terminal_exec: "Shell",
  shell: "Shell",
  bash: "Shell",
  run_command: "Shell",
  exec: "Shell",
  // web
  web_search: "Web search",
  web_fetch: "Fetch",
  web_scrape: "Fetch",
  fetch_url: "Fetch",
  // memory
  remember: "Remember",
  recall: "Recall",
  forget: "Forget",
  // misc chat tools
  schedule_task: "Schedule",
  diff: "Diff",
  // Omega's own orchestration tools — the internal names (run_task_tree, organism_status, …) are
  // protocol ids; the DISPLAY label speaks plain mechanism words so a tool card never reads as
  // internal mythology ("✓ Organism Status" → "✓ System status").
  run_task_tree: "Plan tasks",
  dispatch_task_tree: "Plan tasks",
  run_task_tree_direct: "Plan tasks",
  run_task_tree_society: "Plan tasks",
  run_task_tree_elastic: "Plan tasks",
  drive_task_tree: "Continue plan",
  advance_task_tree: "Continue plan",
  continue_task_tree: "Continue plan",
  inspect_task_tree: "Check plan",
  organism_status: "System status",
  framework_status: "System status",
  request_background_merge: "Merge background work",
  run_society: "Run agents",
  run_orchestration_script: "Run a script with agents",
  society_run: "Run agents",
  spawn_society: "Run agents",
  society_status: "Agent status",
};

/**
 * Salient one-line target for a tool card (UXC-2). Real tool args arrive as an object
 * (`{path,content}`, `{command,args}`, `{query}`, …) or — from every OpenAI-shaped provider — as that
 * object SERIALIZED to a JSON string; dumping either onto the card is noisy and machine-y. Extract the
 * human-meaningful target — the path written, the command run, the query searched, the task planned —
 * the way a polished agent shows `Write · api.ts` not `Write · {"path":"api.ts","content":"…"}`.
 * An unrecognized shape reads as its scalar fields (`latest`, `limit=3`), never as braces and quoted
 * keys: measured in the real TUI, `✓ Plan tasks · {"task":"the test in this repo…` was the card title.
 * Pure; capped at `max` chars.
 *
 * Priority is "what is this action ABOUT": command (+ its args) → query → url → pattern → path → a few
 * common UI targets (selector/text/key) → name/prompt → free-text task fields → id → scalar fields.
 */
const SALIENT_KEYS: readonly string[] = [
  "command", "cmd",
  "query", "q",
  "url",
  "pattern",
  "path", "file_path", "filePath", "filename", "file",
  "selector", "ref",
  "text", "key",
  "name", "prompt",
  "task", "goal", "objective", "fact", "question", "topic", "title", "description", "message", "instruction", "input",
  "id"
];

/**
 * A provider-serialized argument object, parsed. `undefined` when the string is not a JSON object —
 * then it is a human string (a glob, a command line) and prints as-is.
 */
function parseSerializedArgs(value: string): Record<string, unknown> | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A preview that was capped mid-object (`{"task":"the test in this repo…`) cannot parse. Its first
 * string value is still the most useful thing on the card; a shape with no leading string value
 * reads as nothing rather than as a fragment of JSON.
 */
function leadingSerializedValue(value: string): string | undefined {
  const trimmed = value.trim();
  // `{"` only: a brace glob such as `{src,test}/**` is a human string, not a JSON fragment.
  if (!/^\{\s*"/u.test(trimmed)) return undefined;
  const match = /^\{\s*"[^"]*"\s*:\s*"((?:[^"\\]|\\.)*)/u.exec(trimmed);
  if (match === null) return "";
  return (match[1] ?? "").replace(/\\(["\\/])/gu, "$1").replace(/\\[nrt]/gu, " ");
}

/** Scalar fields as `key=value` (a bare `key` for `true`); nested structure is not card material. */
function scalarFieldSummary(obj: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "string" && value.trim().length > 0) parts.push(`${key}=${value.trim()}`);
    else if (typeof value === "number" && Number.isFinite(value)) parts.push(`${key}=${value}`);
    else if (value === true) parts.push(key);
  }
  return parts.join(" ");
}

export function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

export function cap(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export function salientToolDetail(args: unknown, max = 60): string {
  if (args === undefined || args === null) return "";
  if (typeof args === "string") {
    const serialized = parseSerializedArgs(args);
    if (serialized !== undefined) return salientToolDetail(serialized, max);
    const leading = leadingSerializedValue(args);
    return cap(leading ?? partHiddenFirst(args), max);
  }
  if (typeof args !== "object") return cap(String(args), max);

  const obj = args as Record<string, unknown>;
  // Shell/exec: show the command WITH its args so `terminal_exec {command:"git",args:["status"]}` reads "git status".
  const command = asString(obj.command) ?? asString(obj.cmd);
  if (command !== undefined) {
    const extra = Array.isArray(obj.args) ? obj.args.filter((a): a is string => typeof a === "string") : [];
    return cap(extra.length > 0 ? `${command} ${extra.join(" ")}` : command, max);
  }
  for (const key of SALIENT_KEYS) {
    const val = asString(obj[key]);
    if (val !== undefined) return cap(val, max);
  }
  // Unrecognized shape → its scalar fields, never braces and quoted keys.
  return Array.isArray(args) ? "" : cap(scalarFieldSummary(obj), max);
}

/** Title-case a raw snake/kebab tool name as a safe fallback: `custom_thing` → `Custom Thing`. */
export function titleizeToolName(raw: string): string {
  return raw
    .replace(/[_\-.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((w) => (w.length === 0 ? w : w[0]!.toUpperCase() + w.slice(1)))
    .join(" ");
}

/**
 * Human display label for a tool, the way a polished agent surfaces an action. Known names map to a
 * verb; `browser_*` actions read `Browser: <action>`; everything else (incl. MCP `server_tool`) falls
 * back to Title Case. Never returns bare `snake_case`. Empty/garbage in → "Tool" (never blank).
 */
export function toolDisplayName(raw: string | undefined): string {
  if (raw === undefined) return "Tool";
  const key = raw.trim().toLowerCase();
  if (key.length === 0) return "Tool";
  // A delegated member's tool arrives lane-prefixed (`society:file_read`, `elastic:find_files`, see
  // elastic-member-tool-events.ts). The lane is protocol; the operator sees a helper agent's action.
  const lane = /^(?:society|elastic):(.+)$/u.exec(key);
  if (lane !== null) return `Team ${toolDisplayName(lane[1]).toLowerCase()}`;
  const mapped = TOOL_DISPLAY_NAMES[key];
  if (mapped !== undefined) return mapped;
  // Browser action set (built-in + the Playwright MCP `*_browser_*` namespacing) → "Browser: click".
  const browserAt = key.indexOf("browser_");
  if (browserAt !== -1) {
    const action = key.slice(browserAt + "browser_".length).replace(/_/g, " ").trim();
    return action.length > 0 ? `Browser: ${action}` : "Browser";
  }
  return titleizeToolName(raw);
}

/** Collapses runs of identical consecutive lines (`cp: ...` x13 -> 1 line + `(12 more like it)`). */
export function withoutRepeats(text: string): string {
  const lines = text.split("\n");
  if (lines.length < 3) return text;
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    let end = i + 1;
    if (line.trim() !== "") {
      while (end < lines.length && lines[end] === line) end += 1;
    }
    out.push(line);
    const extra = end - i - 1;
    if (extra >= 2) out.push(`(${extra} more like it)`);
    else if (extra === 1) out.push(line);
    i = end;
  }
  return out.join("\n");
}

const MCP_DOUBLE_UNDERSCORE = /^(?:mcp__)?([a-z0-9][a-z0-9_-]*)__(.+)$/iu;
const MCP_COLON_PREFIX = /^mcp:([a-z0-9][a-z0-9_-]*)[:_](.+)$/iu;
const MCP_UNDERSCORE_PREFIX = /^mcp_([a-z0-9][a-z0-9-]*)_(.+)$/iu;

/**
 * True when `raw` names an MCP server tool (`mcp__superhuman__search`, `superhuman__search`,
 * `mcp:linear:list_issues`, `mcp_github_get_pr`). Excludes internal `society:` / `elastic:` lanes.
 */
export function isMcpToolName(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  if (/^(?:society|elastic):/iu.test(trimmed)) return false;
  return (
    MCP_DOUBLE_UNDERSCORE.test(trimmed) ||
    MCP_COLON_PREFIX.test(trimmed) ||
    MCP_UNDERSCORE_PREFIX.test(trimmed)
  );
}

/**
 * Scannable MCP display label: `mcp__superhuman__search` → `mcp:superhuman search`,
 * `superhuman__search_threads` → `mcp:superhuman search threads`.
 */
export function formatMcpToolLabel(raw: string): string {
  const trimmed = raw.trim();
  const match =
    MCP_DOUBLE_UNDERSCORE.exec(trimmed) ??
    MCP_COLON_PREFIX.exec(trimmed) ??
    MCP_UNDERSCORE_PREFIX.exec(trimmed);
  if (match === null) return toolDisplayName(trimmed);
  const server = match[1]!.toLowerCase();
  const action = match[2]!.replace(/[_\-.]+/gu, " ").replace(/\s+/gu, " ").trim().toLowerCase();
  return action.length > 0 ? `mcp:${server} ${action}` : `mcp:${server}`;
}

/**
 * Compact lowercase step label for live trails and settled activity trees:
 * `read src/auth.ts`, `mcp:superhuman search "Hermes"`, `shell pnpm test`.
 */
export function compactToolActionLabel(
  name: string | undefined,
  detail?: string,
  maxDetail = 56,
): string {
  const verb =
    name !== undefined && isMcpToolName(name)
      ? formatMcpToolLabel(name)
      : toolDisplayName(name).toLowerCase();
  const cleanDetail = detail !== undefined ? cap(detail, maxDetail) : "";
  return cleanDetail.length > 0 ? `${verb} ${cleanDetail}` : verb;
}

const URL_IN_DETAIL = /https?:\/\/[^\s"'<>]+/gu;

/** Shrink a single URL by eliding middle path segments while keeping scheme + host + leaf segment/query. */
function shrinkUrlToWidth(url: string, maxWidth: number): string {
  if (url.length <= maxWidth) return url;
  try {
    const parsed = new URL(url);
    const origin = `${parsed.protocol}//${parsed.host}`;
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    const search = parsed.search;
    if (segments.length >= 2) {
      const leaf = segments.at(-1)!;
      const candidate = `${origin}/…/${leaf}${search}`;
      if (candidate.length <= maxWidth) return candidate;
      const noSearch = `${origin}/…/${leaf}`;
      if (noSearch.length <= maxWidth) return noSearch;
    }
    if (origin.length + 2 <= maxWidth) {
      const tailRoom = maxWidth - origin.length - 2;
      const tail = `${parsed.pathname}${search}`.slice(-Math.max(1, tailRoom));
      return `${origin}/…${tail}`;
    }
  } catch {
    // Malformed URL — fall back to plain cap below.
  }
  return cap(url, maxWidth);
}

/**
 * URL-aware detail fitter: preserves hostnames and trailing command/query args by shrinking long URL
 * paths first (`https://api.example.com/v2/…/events`) before falling back to plain capping.
 */
export function fitToolDetail(detail: string, maxWidth: number): string {
  const flat = detail.replace(/\s+/gu, " ").trim();
  const limit = Math.max(8, Math.floor(maxWidth));
  if (flat.length <= limit) return flat;
  const shrunk = flat.replace(URL_IN_DETAIL, (matched) => {
    const otherLen = flat.length - matched.length;
    const urlBudget = Math.max(16, limit - otherLen);
    return shrinkUrlToWidth(matched, urlBudget);
  });
  return cap(shrunk, limit);
}
