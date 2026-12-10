import { cutForDisplay } from "./display-cut.js";

/**
 * The table `omega runs list` (and a bare `omega runs`) prints: one header and one row per run, each cut to the terminal
 * width. Columns: a short id, status, agent, started (age), steps and cost; a cell with no value reads `unknown`, and a long
 * agent name is cut with "…". A row's note (why a run stopped, or was cancelled) goes on its own line under it, as the caller
 * wrote it (a run store's `  reason <CODE>`, a Studio run's `cancelled: <reason> — <message>`).
 * `--json` is not shaped here: it keeps every field of every run.
 */
export interface RunsTableRow {
  readonly id: string;
  readonly status: string | undefined;
  readonly agent: string | undefined;
  /** When the run started (an ISO timestamp), else when it was created; undefined when neither is known. */
  readonly started: string | undefined;
  readonly steps: number | undefined;
  /** The run's cost in USD as a decimal string (`0.0048`), undefined when its record has none. */
  readonly cost: string | undefined;
  readonly note?: string | undefined;
}

/** The width a table is cut to when stdout is not a terminal (a pipe, a file, a test's writer). */
export const RUNS_TABLE_DEFAULT_WIDTH = 80;
const UNKNOWN = "unknown";
const GAP = "  ";
const AGENT_MIN = 5;

/** The columns of the process's terminal, or 80 when stdout is not a terminal or reports no width. */
export function terminalColumns(): number {
  const columns = process.stdout.isTTY === true ? process.stdout.columns : undefined;
  return typeof columns === "number" && Number.isSafeInteger(columns) && columns > 0 ? columns : RUNS_TABLE_DEFAULT_WIDTH;
}

/**
 * The id's short form: an id of 12 characters or fewer as it is; else the part after its last `_` (Studio's
 * `workflow_run_<uuid>`, a run store's `durable_run_<uuid>`), cut to its first 8 characters.
 */
export function shortRunId(id: string): string {
  if (id.length <= 12) return id;
  const tail = id.slice(id.lastIndexOf("_") + 1);
  return (tail.length >= 8 ? tail : id).slice(0, 8);
}

/** `12s ago`, `5m ago`, `3h ago`, `2d ago`; `unknown` for a missing or unreadable time. */
export function runAge(started: string | undefined, now: number): string {
  const time = started === undefined ? Number.NaN : Date.parse(started);
  if (!Number.isFinite(time)) return UNKNOWN;
  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

/** The table's lines (header first); a header or run row is at most `width` characters. */
export function runsTableLines(rows: readonly RunsTableRow[], width: number, now: number = Date.now()): string[] {
  const cells = rows.map((row) => ({
    id: shortRunId(row.id),
    status: row.status === undefined || row.status === "" ? UNKNOWN : row.status,
    agent: row.agent === undefined || row.agent === "" ? UNKNOWN : row.agent,
    started: runAge(row.started, now),
    steps: row.steps === undefined ? UNKNOWN : String(row.steps),
    cost: row.cost === undefined ? UNKNOWN : `$${row.cost}`
  }));
  const header = { id: "ID", status: "STATUS", agent: "AGENT", started: "STARTED", steps: "STEPS", cost: "COST" };
  const all = [header, ...cells];
  const widthOf = (key: keyof typeof header) => Math.max(...all.map((cell) => cell[key].length));
  const fixed = (["id", "status", "started", "steps"] as const).map(widthOf);
  const costWidth = widthOf("cost");
  // The agent column takes what the other columns and the five gaps leave, and no more than its longest name.
  const agentWidth = Math.max(AGENT_MIN, Math.min(widthOf("agent"), width - fixed.reduce((sum, n) => sum + n, 0) - costWidth - GAP.length * 5));
  const fit = (text: string, size: number) => (text.length > size ? cutForDisplay(text, size - 1, "…") : text).padEnd(size);
  const cut = (text: string) => text.length > width ? cutForDisplay(text, Math.max(1, width - 1), "…") : text;
  const line = (cell: typeof header) => cut([
    fit(cell.id, fixed[0]!), fit(cell.status, fixed[1]!), fit(cell.agent, agentWidth), fit(cell.started, fixed[2]!), fit(cell.steps, fixed[3]!), cell.cost
  ].join(GAP).trimEnd());
  const lines = [line(header)];
  rows.forEach((row, index) => {
    lines.push(line(cells[index]!));
    if (row.note !== undefined && row.note !== "") lines.push(row.note);
  });
  return lines;
}

/** The line under a bare `omega runs` table: where the subcommands are. */
export const BARE_RUNS_HINT = "More: omega runs get <runId> · list --json (full ids) · omega runs --help";
