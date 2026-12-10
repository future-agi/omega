import { completedRunText, nativeAppJournal, snapshotComposedRunOptions, surfaceHandoffsUnlessSet } from "./composed-runs.js";
import type { OmegaAppRunOptions } from "./framework.js";
import { ownField } from "./own-fields.js";
import type { AgentId, RunOutput } from "./types.js";

/** The most cells (agents x tasks) one table may hold; `maxCells` may only lower it. */
export const SPREADSHEET_SWARM_MAX_CELLS = 1000;
const MAX_AGENTS = 64;
const MAX_CONCURRENCY = 64;
const DEFAULT_CONCURRENCY = 4;
const WHO = "Spreadsheet swarm";

/** The existing app owns registration, providers, tools, approvals, memory and routing. */
export interface SpreadsheetSwarmOptions {
  readonly app: {
    run(agentId: AgentId, input: string, options?: OmegaAppRunOptions): Promise<RunOutput>;
  };
  /** One to sixty-four distinct registered agent ids: the table's columns, in this order. */
  readonly agents: readonly AgentId[];
  /** Cells in flight at once, an integer from 1 through 64; defaults to 4. */
  readonly concurrency?: number;
  /** Largest table `run` accepts, an integer from 1 through 1000; defaults to 1000. */
  readonly maxCells?: number;
}

export type SpreadsheetSwarmCellStatus = "completed" | "failed" | "aborted";

export interface SpreadsheetSwarmRow {
  readonly agentId: AgentId;
  readonly task: string;
  readonly status: SpreadsheetSwarmCellStatus;
  /** The cell's answer text, on a completed cell. */
  readonly output?: string;
  /** The rejection (or the signal's reason, for an aborted cell), on a failed or aborted cell. */
  readonly error?: unknown;
  /** Wall-clock milliseconds the cell ran; 0 for a cell abort kept from starting. */
  readonly durationMs: number;
}

export interface SpreadsheetSwarmResult {
  /** One row per cell, task by task, agents in configured order within each task. */
  readonly rows: readonly SpreadsheetSwarmRow[];
  /** The rows as RFC 4180 CSV: agentId,task,status,output,error,durationMs, with formula-like cells defused. */
  toCsv(): string;
}

export interface SpreadsheetSwarm {
  /**
   * Runs every agent on every task. One failing cell never fails the table; abort stops new cells and marks
   * the rest aborted, and `run` settles once the cells already in flight have settled (an `app.run` that
   * ignores the signal keeps the table waiting). Rejects only for invalid input, a table over `maxCells`
   * (checked before a task array or CSV is read in full), or unsupported run options, all before any cell
   * starts. Cells are independent: given a `sessionId`, each cell runs in its own session
   * `${sessionId}/${agentId}/${taskIndex}` (none without one), while the signal and the user, org and
   * workspace identity are shared.
   */
  run(tasks: readonly string[] | { readonly csv: string }, runOptions?: OmegaAppRunOptions): Promise<SpreadsheetSwarmResult>;
}

/** Every registered agent on every task, `concurrency` cells at a time, each an ordinary `app.run`. */
export function createSpreadsheetSwarm(options: SpreadsheetSwarmOptions): SpreadsheetSwarm {
  const app = ownField(options, "app");
  const run = app == null ? undefined : ownField(app, "run");
  if (typeof run !== "function") throw new TypeError(`${WHO} requires an app.run function.`);
  // Independent cells must not replay each other's tool receipts from one constructor journal.
  if (nativeAppJournal(app) !== undefined) {
    throw new TypeError(`${WHO} cannot use an app whose runtime has a constructor journal: cell runs would share its tool receipts. Construct the app without a journal.`);
  }
  const supplied = ownField(options, "agents");
  const count = supplied == null ? undefined : ownField(supplied, "length");
  if (!Array.isArray(supplied) || typeof count !== "number" || count < 1 || count > MAX_AGENTS) {
    throw new RangeError(`${WHO} requires 1..${MAX_AGENTS} agents.`);
  }
  const agents: AgentId[] = [];
  for (let index = 0; index < count; index++) {
    const id: unknown = ownField(supplied, index);
    if (typeof id !== "string" || id.trim().length === 0) throw new TypeError(`${WHO} agent ids must be non-empty strings.`);
    if (agents.includes(id)) throw new TypeError(`${WHO} agents must be distinct.`);
    agents.push(id);
  }
  const concurrency = integerOption(ownField(options, "concurrency"), DEFAULT_CONCURRENCY, MAX_CONCURRENCY, "concurrency");
  const maxCells = integerOption(ownField(options, "maxCells"), SPREADSHEET_SWARM_MAX_CELLS, SPREADSHEET_SWARM_MAX_CELLS, "maxCells");

  return {
    async run(input, runOptions) {
      const tasks = readTasks(input, agents.length, maxCells);
      const cells = tasks.length * agents.length;
      const controls = surfaceHandoffsUnlessSet(snapshotComposedRunOptions(runOptions, WHO));
      const signal = ownField(controls, "signal");
      const sessionId = ownField(controls, "sessionId");
      // A shared session would let a cell read the turns other cells appended: each cell gets its own.
      const cellOptions = (agentId: AgentId, taskIndex: number): OmegaAppRunOptions => sessionId === undefined ? controls
        : Object.assign(Object.create(null) as OmegaAppRunOptions, controls, { sessionId: `${sessionId}/${agentId}/${taskIndex}` });
      const rows: SpreadsheetSwarmRow[] = new Array(cells);
      let next = 0;
      const worker = async (): Promise<void> => {
        for (let index = next++; index < cells; index = next++) {
          const agentId = agents[index % agents.length]!;
          const taskIndex = Math.floor(index / agents.length);
          const task = tasks[taskIndex]!;
          if (signal?.aborted) {
            rows[index] = { agentId, task, status: "aborted", error: signal.reason, durationMs: 0 };
            continue;
          }
          const started = performance.now();
          try {
            const output = await Reflect.apply(run, app, [agentId, task, cellOptions(agentId, taskIndex)]) as RunOutput;
            rows[index] = { agentId, task, status: "completed", output: completedRunText(output, WHO), durationMs: elapsed(started) };
          } catch (error) {
            rows[index] = { agentId, task, status: signal?.aborted ? "aborted" : "failed", error, durationMs: elapsed(started) };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, cells) }, worker));
      return { rows, toCsv: () => toCsv([CSV_HEADER, ...rows.map(csvRecord)]) };
    }
  };
}

const CSV_HEADER = ["agentId", "task", "status", "output", "error", "durationMs"] as const;

function csvRecord(row: SpreadsheetSwarmRow): string[] {
  return [row.agentId, row.task, row.status, row.output ?? "", row.error === undefined ? "" : errorText(row.error), String(row.durationMs)];
}

/** A rejection may be any value; one with no string form must not keep the rest of the table from being written. */
function errorText(error: unknown): string {
  try {
    const text: unknown = error instanceof Error ? error.message : String(error);
    return typeof text === "string" ? text : "[unprintable error]";
  } catch {
    return "[unprintable error]";
  }
}

function elapsed(started: number): number { return Math.max(0, Math.round(performance.now() - started)); }

function integerOption(value: unknown, fallback: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${WHO} ${name} must be an integer from 1 through ${max}.`);
  }
  return value;
}

/** The tasks, refused (RangeError) once they would exceed `maxCells` before more than that is read. */
function readTasks(input: unknown, agentCount: number, maxCells: number): string[] {
  // A CSV stops at the first task past the cap, so its count is a lower bound: "at least".
  const tooMany = (tasks: number, partial = false): RangeError => new RangeError(
    `${WHO}: ${partial ? "at least " : ""}${tasks * agentCount} cells (${agentCount} agents x ${partial ? "at least " : ""}${tasks} tasks) exceed maxCells ${maxCells}.`);
  let tasks: unknown[];
  if (Array.isArray(input)) {
    const length: unknown = ownField(input, "length");
    if (typeof length === "number" && length * agentCount > maxCells) throw tooMany(length);
    tasks = typeof length === "number" ? Array.from({ length }, (_, index): unknown => ownField(input, index)) : [];
  } else if (input !== null && typeof input === "object" && typeof ownField(input, "csv") === "string") {
    const limit = Math.floor(maxCells / agentCount);
    let column = -1;
    tasks = [];
    let header = true;
    csvRecords(ownField(input, "csv") as string, (record) => {
      if (header) {
        header = false;
        column = record.map((name) => name.trim()).indexOf("task");
        if (column < 0) throw new TypeError(`${WHO}: CSV has no "task" column.`);
        return;
      }
      if (!record.some((field) => field !== "")) return;
      tasks.push(record[column]);
      if (tasks.length > limit) throw tooMany(tasks.length, true);
    });
    if (header) throw new TypeError(`${WHO}: CSV has no "task" column.`);
  } else {
    throw new TypeError(`${WHO} tasks must be an array of strings or { csv }.`);
  }
  if (tasks.length === 0) throw new TypeError(`${WHO} requires at least one task.`);
  for (const task of tasks) {
    if (typeof task !== "string" || task.trim().length === 0) throw new TypeError(`${WHO} tasks must be non-empty strings.`);
  }
  return tasks as string[];
}

/**
 * RFC 4180 records (CRLF or LF line ends, a leading byte-order mark ignored). A final empty line is not a record.
 * A carriage return outside a quoted field must begin a CRLF line end.
 */
export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  csvRecords(text, (record) => { records.push(record); });
  return records;
}

/** Hands each record to `onRecord` as soon as it is read, so a caller can stop (by throwing) partway. */
function csvRecords(text: string, onRecord: (record: string[]) => void): void {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let record: string[] = [];
  let field = "";
  let index = 0;
  let quotedField = false;
  const endField = (): void => { record.push(field); field = ""; quotedField = false; };
  const endRecord = (): void => { endField(); const done = record; record = []; onRecord(done); };
  const lineEnd = (at: number): number => (source[at] === "\n" ? 1 : source[at] === "\r" && source[at + 1] === "\n" ? 2 : 0);
  while (index < source.length) {
    const char = source[index]!;
    if (char === '"' && field === "" && !quotedField) {
      quotedField = true;
      index++;
      for (;;) {
        if (index >= source.length) throw new SyntaxError("CSV has an unterminated quoted field.");
        const inner = source[index]!;
        if (inner === '"') {
          if (source[index + 1] === '"') { field += '"'; index += 2; continue; }
          index++;
          break;
        }
        field += inner;
        index++;
      }
      if (index < source.length && source[index] !== "," && lineEnd(index) === 0) {
        throw new SyntaxError("CSV has text after a closing quote; double a quote inside a quoted field.");
      }
      continue;
    }
    if (char === ",") { endField(); index++; continue; }
    const end = lineEnd(index);
    if (end > 0) { endRecord(); index += end; continue; }
    if (char === "\r") throw new SyntaxError("CSV has a carriage return that does not end a line; quote a field that contains one.");
    if (char === '"') throw new SyntaxError("CSV has a quote inside an unquoted field; quote the whole field.");
    field += char;
    index++;
  }
  if (field !== "" || quotedField || record.length > 0) endRecord();
}

/**
 * RFC 4180 CSV, each record ended by CRLF. A cell a spreadsheet would read as a formula (starting with
 * =, +, -, @, tab or carriage return) is prefixed with a single quote.
 */
export function toCsv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map((cell) => {
    const safe = /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  }).join(",") + "\r\n").join("");
}
