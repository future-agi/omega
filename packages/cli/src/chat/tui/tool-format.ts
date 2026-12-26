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

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function cap(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The last folders and the name of a path, as many as fit: `…/notes/todo.txt`. */
function endOfPath(file: string, max: number): string {
  const one = file.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  const from = one.slice(-(max - 1)).search(/[\\/]/);
  return `…${one.slice(one.length - (max - 1) + Math.max(0, from))}`;
}

export function salientToolDetail(args: unknown, max = 60): string {
  if (args === undefined || args === null) return "";
  if (typeof args === "string") {
    const serialized = parseSerializedArgs(args);
    if (serialized !== undefined) return salientToolDetail(serialized, max);
    const leading = leadingSerializedValue(args);
    return cap(leading ?? args, max);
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

/**
 * Tool-call-aware detail for the live card header. `find_files` and `glob` need both the
 * pattern and search root to distinguish calls such as `{name:"*.ts", path:"."}` and
 * `{name:"*.tsx", path:"."}`; the generic priority intentionally picks only one field.
 *
 * Keep this exception local to those two tools. Every other tool retains
 * `salientToolDetail`'s established command/query/url/pattern/path priority. Find-shaped
 * calls also never fall back to a raw JSON object in the terminal.
 */
export function salientToolCallDetail(toolName: string, args: unknown, max = 60): string {
  const normalizedName = toolName.trim().toLowerCase();
  if (normalizedName === "file_write" || normalizedName === "edit_file") {
    // The row says which file was changed, so a long path gives up its beginning and not the name.
    const file = typeof args === "object" && args !== null ? asString((args as Record<string, unknown>).path) : undefined;
    if (file !== undefined) return endOfPath(file, max);
  }
  if (normalizedName !== "find_files" && normalizedName !== "glob") {
    return salientToolDetail(args, max);
  }

  let findArgs = args;
  if (typeof args === "string") {
    try {
      findArgs = JSON.parse(args) as unknown;
    } catch {
      // A non-JSON string is already a human-readable glob.
      return cap(args, max);
    }
  }
  if (typeof findArgs !== "object" || findArgs === null || Array.isArray(findArgs)) return "";

  const obj = findArgs as Record<string, unknown>;
  const pattern = asString(obj.name) ?? asString(obj.pattern) ?? asString(obj.glob);
  const root = asString(obj.path) ?? asString(obj.root);
  if (pattern !== undefined && root !== undefined) return cap(`${pattern} in ${root}`, max);
  return cap(pattern ?? root ?? "", max);
}

/**
 * A delegated member's objective as its card target: the first non-empty line, capped. The objective
 * is the member's whole prompt (parent task context, planning notes, capability lists); measured in
 * the real TUI, a failed member card printed all of it as the card title.
 */
export function memberObjectiveDetail(objective: string, max = 80): string {
  const first = objective.split("\n").find((line) => line.trim().length > 0) ?? "";
  return cap(first, max);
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
