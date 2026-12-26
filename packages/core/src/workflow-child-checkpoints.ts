// Per-child-run checkpoint store: the one place a descendant's checkpoints live.
//
// A parent snapshot keeps only its direct child's fork history (`checkpointWithoutDescendantHistory`), because copying every
// descendant's history into every ancestor would multiply storage at each depth. This store keeps each child run's own
// checkpoints under its run id instead, so storage grows with the number of child runs and not with the nesting depth,
// and any child's list can be read back by its id.

import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import type { AgentWorkflowCheckpoint } from "./workflow.js";

/** One child run's record: where it sits in its parent, and its checkpoints (every phase), oldest first. */
export interface WorkflowChildCheckpointEntry {
  readonly childRunId: string;
  readonly workflowId: string;
  readonly parentRunId: string;
  readonly nodeId: string;
  readonly itemIndex?: number;
  readonly checkpoints: readonly AgentWorkflowCheckpoint[];
}

/** The child runs one parent checkpoint holds, by step node and item. */
export interface WorkflowChildCheckpointLink {
  readonly nodeId: string;
  readonly itemIndex?: number;
  readonly childRunId: string;
}

/**
 * Where a descendant's checkpoints are kept, by child run id. A child with no entry reads as having no history.
 * `InMemoryWorkflowChildCheckpointStore`, `FileWorkflowChildCheckpointStore` and `SqliteWorkflowChildCheckpointStore` are built in; pass one as the runner's
 * `childCheckpoints` option.
 */
export interface WorkflowChildCheckpointStore {
  /** Stores a child run's checkpoints, replacing any earlier entry for the same child run id. */
  recordChild(entry: WorkflowChildCheckpointEntry): Promise<void>;
  /**
   * Adds checkpoints to a child run's entry, creating the entry when it has none, and skips an id the entry already holds. The
   * runner calls it at each checkpoint, so a child's history costs time in proportion to its checkpoints. A store without it gets
   * the whole entry through `recordChild` instead.
   */
  appendChildCheckpoints?(entry: Omit<WorkflowChildCheckpointEntry, "checkpoints">, checkpoints: readonly AgentWorkflowCheckpoint[]): Promise<void>;
  /** Records which child runs each of a parent run's checkpoints holds. */
  linkCheckpoints(parentRunId: string, checkpoints: readonly { readonly checkpointId: string; readonly links: readonly WorkflowChildCheckpointLink[] }[]): Promise<void>;
  /** A child run's stored checkpoints, oldest first; empty for a child with no entry. */
  childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]>;
  /** The child run a parent checkpoint holds for a step node (and item of a `map` step), or `undefined`. */
  childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined>;
  /** Deletes the entries of the child runs a run reaches, and of theirs in turn, with their links, except the child runs another run still links to. */
  deleteRun(runId: string): Promise<void>;
  /** How many child runs have an entry. */
  size(): Promise<number>;
}

interface ChildCheckpointData {
  children: Map<string, WorkflowChildCheckpointEntry>;
  links: Map<string, string>;
  /** The checkpoint ids each entry holds, kept beside it so an append does not read the whole entry. Built when first needed. */
  held: Map<string, Set<string>>;
}

const newData = (): ChildCheckpointData => ({ children: new Map(), links: new Map(), held: new Map() });

/** The item index every store keys a step that has none by: a `map` item has an index of 0 or more. */
const NO_ITEM = -1;

/** Whether a value can be the index of a `map` item: a whole number, 0 or more. */
const isItemIndex = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Refuses an item index that is not a whole number of 0 or more; `undefined` (a step with no item) is allowed. */
function checkItemIndex(itemIndex: unknown): void {
  if (itemIndex !== undefined && !isItemIndex(itemIndex)) throw new TypeError("The item index of a child run must be a whole number of 0 or more.");
}

/** The stored form of an item index: `NO_ITEM` for none, the index itself for an item, `undefined` for a value that names no item (nothing is found). */
function canonicalItem(itemIndex: number | undefined): number | undefined {
  return itemIndex === undefined ? NO_ITEM : isItemIndex(itemIndex) ? itemIndex : undefined;
}

// Ids carry no NUL, so a NUL-joined key cannot collide.
const linkKey = (parentRunId: string, checkpointId: string, nodeId: string, itemIndex: number | undefined): string =>
  `${parentRunId}\u0000${checkpointId}\u0000${nodeId}\u0000${itemIndex === undefined ? String(NO_ITEM) : String(itemIndex)}`;
const linkParent = (key: string): string => key.slice(0, key.indexOf("\u0000"));

function applyRecord(data: ChildCheckpointData, entry: WorkflowChildCheckpointEntry): void {
  checkItemIndex(entry.itemIndex);
  data.children.set(entry.childRunId, entry);
  data.held.delete(entry.childRunId);
}

function applyAppend(data: ChildCheckpointData, meta: Omit<WorkflowChildCheckpointEntry, "checkpoints">, checkpoints: readonly AgentWorkflowCheckpoint[]): void {
  checkItemIndex(meta.itemIndex);
  let entry = data.children.get(meta.childRunId);
  if (entry === undefined) { entry = { ...meta, checkpoints: [] }; data.children.set(meta.childRunId, entry); }
  let held = data.held.get(meta.childRunId);
  if (held === undefined) { held = new Set(entry.checkpoints.map((item) => item.id)); data.held.set(meta.childRunId, held); }
  const added = checkpoints.filter((item) => !held!.has(item.id));
  if (added.length === 0) return;
  for (const item of added) held.add(item.id);
  // The entry is replaced by one whose list holds the new ones; the list is copied only when the entry was read from outside.
  (entry.checkpoints as AgentWorkflowCheckpoint[]).push(...added);
}

function applyLinks(
  data: ChildCheckpointData, parentRunId: string,
  checkpoints: readonly { readonly checkpointId: string; readonly links: readonly WorkflowChildCheckpointLink[] }[]
): void {
  for (const { links } of checkpoints) for (const link of links) checkItemIndex(link.itemIndex);
  for (const { checkpointId, links } of checkpoints) {
    for (const link of links) data.links.set(linkKey(parentRunId, checkpointId, link.nodeId, link.itemIndex), link.childRunId);
  }
}

/**
 * What a delete of `runId` removes, from the edges the stores hold: the child runs a run reaches (recorded under it, or linked from it, and
 * theirs in turn), minus the ones another run still links to and what hangs below those. One pass over the edges, whatever the depth.
 * `parentOf` gives each entry's parent; `linksOf` the child runs a run's checkpoints link to; `linkedFrom` the runs that link to a child.
 */
export function childRowsToDelete(
  runId: string, parentOf: ReadonlyMap<string, string>, linksOf: ReadonlyMap<string, readonly string[]>, linkedFrom: ReadonlyMap<string, readonly string[]>
): Set<string> {
  return childRowsToDeleteFrom([runId], childrenUnder(parentOf), linksOf, linkedFrom, parentOf);
}

/** The entries under each parent id, from each entry's parent. */
function childrenUnder(parentOf: ReadonlyMap<string, string>): Map<string, string[]> {
  const under = new Map<string, string[]>();
  for (const [child, parent] of parentOf) { const list = under.get(parent); if (list === undefined) under.set(parent, [child]); else list.push(child); }
  return under;
}

/**
 * What a delete of every run in `runIds` removes at once, in one pass over the edges: the child runs the runs reach, minus the ones a
 * run that is not going still links to and what hangs below those. `under` is {@link childrenUnder} of `parentOf`, built once by a
 * caller that deletes many runs.
 */
function childRowsToDeleteFrom(
  runIds: readonly string[], under: ReadonlyMap<string, readonly string[]>, linksOf: ReadonlyMap<string, readonly string[]>,
  linkedFrom: ReadonlyMap<string, readonly string[]>, parentOf: ReadonlyMap<string, string>
): Set<string> {
  const reached = new Set<string>();
  const queue = [...runIds];
  for (let next = 0; next < queue.length; next += 1) {
    const parent = queue[next]!;
    for (const list of [under.get(parent), linksOf.get(parent)]) {
      for (const child of list ?? []) {
        if (!reached.has(child) && parentOf.has(child)) { reached.add(child); queue.push(child); }
      }
    }
  }
  const going = new Set([...runIds, ...reached]);
  const kept = new Set<string>();
  const keepQueue: string[] = [];
  for (const child of reached) {
    if ((linkedFrom.get(child) ?? []).some((holder) => !going.has(holder))) { kept.add(child); keepQueue.push(child); }
  }
  // What a kept child holds stays with it: its own child runs, and the ones it links to.
  for (let next = 0; next < keepQueue.length; next += 1) {
    const holder = keepQueue[next]!;
    for (const list of [under.get(holder), linksOf.get(holder)]) {
      for (const child of list ?? []) {
        if (reached.has(child) && !kept.has(child)) { kept.add(child); keepQueue.push(child); }
      }
    }
  }
  const doomed = new Set<string>();
  for (const id of reached) if (!kept.has(id)) doomed.add(id);
  return doomed;
}

/**
 * Deletes the entries of the child runs a run reaches (recorded under it, or linked from it, and theirs in turn), with the links
 * of the run and of the deleted children, except the child runs another run still links to. A fork holds the child runs it
 * inherited through links of its own, so they stay, with the child runs below them, until the last run that links to them is deleted.
 */
function applyDelete(data: ChildCheckpointData, runId: string): void {
  const parentOf = new Map<string, string>();
  for (const entry of data.children.values()) parentOf.set(entry.childRunId, entry.parentRunId);
  const linksOf = new Map<string, string[]>();
  const linkedFrom = new Map<string, string[]>();
  for (const [key, child] of data.links) {
    const parent = linkParent(key);
    const out = linksOf.get(parent); if (out === undefined) linksOf.set(parent, [child]); else out.push(child);
    const into = linkedFrom.get(child); if (into === undefined) linkedFrom.set(child, [parent]); else into.push(parent);
  }
  const doomed = childRowsToDelete(runId, parentOf, linksOf, linkedFrom);
  const owners = new Set([runId, ...doomed]);
  for (const id of doomed) { data.children.delete(id); data.held.delete(id); }
  for (const key of [...data.links.keys()]) if (owners.has(linkParent(key))) data.links.delete(key);
}

/** A child checkpoint store kept in process memory; lost when the process exits. */
export class InMemoryWorkflowChildCheckpointStore implements WorkflowChildCheckpointStore {
  private readonly data: ChildCheckpointData = newData();

  async recordChild(entry: WorkflowChildCheckpointEntry): Promise<void> {
    applyRecord(this.data, { ...entry, checkpoints: [...entry.checkpoints] });
  }

  async appendChildCheckpoints(entry: Omit<WorkflowChildCheckpointEntry, "checkpoints">, checkpoints: readonly AgentWorkflowCheckpoint[]): Promise<void> {
    applyAppend(this.data, entry, checkpoints);
  }

  async linkCheckpoints(parentRunId: string, checkpoints: readonly { readonly checkpointId: string; readonly links: readonly WorkflowChildCheckpointLink[] }[]): Promise<void> {
    applyLinks(this.data, parentRunId, checkpoints);
  }

  async childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]> {
    return [...(this.data.children.get(childRunId)?.checkpoints ?? [])];
  }

  async childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined> {
    if (canonicalItem(itemIndex) === undefined) return undefined;
    return this.data.links.get(linkKey(parentRunId, parentCheckpointId, nodeId, itemIndex));
  }

  async deleteRun(runId: string): Promise<void> {
    applyDelete(this.data, runId);
  }

  async size(): Promise<number> {
    return this.data.children.size;
  }
}

interface ChildCheckpointFile {
  /** 2: the item index has one stored form (`-1` for none). A build that reads only version 1 refuses the file with that message. */
  readonly version: 1 | 2;
  readonly children: readonly WorkflowChildCheckpointEntry[];
  readonly links: readonly (readonly [string, string])[];
}

type ParentCheckpointLinks = Parameters<WorkflowChildCheckpointStore["linkCheckpoints"]>[1];

/**
 * One line of the file store's journal, written since the file was last written whole: checkpoints appended to a child's entry, or the
 * links of a parent's checkpoints. A links line has no `entry`, so a build from before it throws on the journal and writes nothing over
 * it; with an `entry` that build would drop the links and then delete the journal that held them.
 */
type ChildCheckpointJournalLine =
  | { readonly entry: Omit<WorkflowChildCheckpointEntry, "checkpoints">; readonly checkpoints: readonly AgentWorkflowCheckpoint[] }
  | { readonly links: { readonly parentRunId: string; readonly checkpoints: ParentCheckpointLinks } };

/** Whether the file has bytes and its last one is not a newline: the mark of an append a stop cut short. A missing file does not. */
async function endsMidLine(file: string): Promise<boolean> {
  let handle;
  try { handle = await open(file, "r"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally { await handle.close(); }
}

/**
 * A child checkpoint store kept in one JSON file. Writes take a cross-process file lock and merge into a fresh read, as
 * `FileWorkflowRunStore` does, and reads re-load the file. A missing file reads as an empty store. Checkpoints a running child
 * appends, and the links of each checkpoint of a run, go to a journal beside the file (`<file>.journal`, one JSON line each), so
 * each costs time in proportion to what it adds. The file is written whole when a child returns, when a run that holds one ends or
 * pauses, and on a delete; that write folds the journal in and removes it.
 */
export class FileWorkflowChildCheckpointStore implements WorkflowChildCheckpointStore {
  /** By parent run, the checkpoints whose links this store put in the journal; dropped when the run ends, pauses or is deleted. */
  private readonly linked = new Map<string, Set<string>>();

  /** @param filePath the store file; its directory is created on the first write. */
  constructor(private readonly filePath: string) {}

  private get journalPath(): string { return `${this.filePath}.journal`; }

  async recordChild(entry: WorkflowChildCheckpointEntry): Promise<void> {
    checkItemIndex(entry.itemIndex);
    await this.mutate((data) => applyRecord(data, entry));
  }

  async appendChildCheckpoints(entry: Omit<WorkflowChildCheckpointEntry, "checkpoints">, checkpoints: readonly AgentWorkflowCheckpoint[]): Promise<void> {
    checkItemIndex(entry.itemIndex);
    if (checkpoints.length > 0) await this.journal({ entry, checkpoints });
  }

  private async journal(line: ChildCheckpointJournalLine): Promise<void> {
    await withFileStoreLock(this.filePath, "workflow child checkpoint store", async () => {
      await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      // A stop in the middle of an append leaves a last line with no newline. The new line starts after one, so that cut line is
      // the only one a read skips and the records after it stay readable.
      const start = await endsMidLine(this.journalPath) ? "\n" : "";
      await appendFile(this.journalPath, `${start}${JSON.stringify(line)}\n`, { encoding: "utf8", mode: 0o600 });
    });
  }

  async linkCheckpoints(parentRunId: string, checkpoints: readonly { readonly checkpointId: string; readonly links: readonly WorkflowChildCheckpointLink[] }[]): Promise<void> {
    for (const { links } of checkpoints) for (const link of links) checkItemIndex(link.itemIndex);
    const [first, ...others] = checkpoints;
    const linked = this.linked.get(parentRunId) ?? new Set<string>();
    // The runner links a new checkpoint at each step, and gives all of a run's links once more when the run ends or pauses. That one
    // write folds the journal in, so what the run leaves is a file that a build from before the links lines reads.
    if (first !== undefined && others.length === 0 && !linked.has(first.checkpointId)) {
      await this.journal({ links: { parentRunId, checkpoints } });
      this.linked.set(parentRunId, linked.add(first.checkpointId));
      return;
    }
    await this.mutate((data) => applyLinks(data, parentRunId, checkpoints));
    this.linked.delete(parentRunId);
  }

  async childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]> {
    return [...((await this.read()).children.get(childRunId)?.checkpoints ?? [])];
  }

  async childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined> {
    if (canonicalItem(itemIndex) === undefined) return undefined;
    return (await this.read()).links.get(linkKey(parentRunId, parentCheckpointId, nodeId, itemIndex));
  }

  async deleteRun(runId: string): Promise<void> {
    // The journal is folded in first: a stop between the delete and the journal's removal would bring back what its lines hold.
    await this.mutate((data) => applyDelete(data, runId), true);
    this.linked.delete(runId);
  }

  async size(): Promise<number> {
    return (await this.read()).children.size;
  }

  private async mutate(change: (data: ChildCheckpointData) => void, foldFirst = false): Promise<void> {
    await withFileStoreLock(this.filePath, "workflow child checkpoint store", async () => {
      const data = await this.read();
      if (foldFirst && await stat(this.journalPath).then(() => true, () => false)) await this.writeWhole(data);
      change(data);
      await this.writeWhole(data);
    });
  }

  private async writeWhole(data: ChildCheckpointData): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const file: ChildCheckpointFile = { version: 2, children: [...data.children.values()], links: [...data.links.entries()] };
    await writeFile(tmpPath, `${JSON.stringify(file)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
    // The file now holds what the journal held. A stop between the two steps leaves lines a read applies again: a checkpoint is
    // skipped by its id, and a link is set to the same child run.
    await rm(this.journalPath, { force: true });
  }

  /**
   * The text of the store file and of its journal, as they stood together. A read takes no lock, and a whole write replaces the file and
   * then removes the journal, so a file from before that write with the journal from after it would miss what the journal held. Both are
   * read again when the path names another file by then. The file stays open until that check, so its inode number cannot be used again.
   */
  private async readTexts(): Promise<{ file: string | undefined; journal: string | undefined }> {
    const ifMissing = (error: NodeJS.ErrnoException): undefined => { if (error.code !== "ENOENT") throw error; return undefined; };
    for (;;) {
      const handle = await open(this.filePath, "r").catch(ifMissing);
      try {
        const file = await handle?.readFile("utf8");
        const journal = await readFile(this.journalPath, "utf8").catch(ifMissing);
        const [read, current] = [await handle?.stat({ bigint: true }), await stat(this.filePath, { bigint: true }).catch(ifMissing)];
        if (read?.ino === current?.ino) return { file, journal };
      } finally { await handle?.close(); }
    }
  }

  private async read(): Promise<ChildCheckpointData> {
    const data = newData();
    const texts = await this.readTexts();
    if (texts.file !== undefined) {
      const file = JSON.parse(texts.file) as Partial<ChildCheckpointFile> | null;
      if (file === null || typeof file !== "object" || (file.version !== 1 && file.version !== 2) || !Array.isArray(file.children) || !Array.isArray(file.links)) {
        throw new Error(`The workflow child checkpoint store ${this.filePath} is not a version 1 or 2 store file.`);
      }
      for (const entry of file.children) data.children.set(entry.childRunId, entry);
      // A version 1 file keyed a step with no item by an empty index.
      for (const [key, childRunId] of file.links) data.links.set(key.endsWith("\u0000") ? `${key}${NO_ITEM}` : key, childRunId);
    }
    for (const line of (texts.journal ?? "").split("\n")) {
      if (line === "") continue;
      let parsed: ChildCheckpointJournalLine;
      // A line cut short by a stop has no newline; the next append starts a new line, so a cut line is skipped on its own.
      try { parsed = JSON.parse(line) as ChildCheckpointJournalLine; } catch { continue; }
      if ("links" in parsed) applyLinks(data, parsed.links.parentRunId, parsed.links.checkpoints);
      else applyAppend(data, parsed.entry, parsed.checkpoints);
    }
    return data;
  }
}

/** The part of a SQLite connection the child checkpoint store uses; `node:sqlite`'s `DatabaseSync` fits it. */
export interface WorkflowChildCheckpointDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: never[]): unknown;
    get(...params: never[]): unknown;
    all(...params: never[]): unknown[];
  };
}

const CHILD_RUN_TABLE = "omega_child_checkpoint_runs";
const CHILD_LINK_TABLE = "omega_child_checkpoint_links";
const CHILD_ITEM_TABLE = "omega_child_checkpoint_items";

/** Whether an error from SQLite says the database or a table is busy or locked, which a short wait can clear. */
export function isBusyStoreError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { code, errcode, message } = error as { code?: unknown; errcode?: unknown; message?: unknown };
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || errcode === 5 || errcode === 6) return true;
  return typeof message === "string" && /database (table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message);
}

/** Runs `work`, waiting and trying again while SQLite says it is busy, for about three seconds at most; any other error, or the last busy one, is thrown. */
function retryWhileBusy<T>(work: () => T): T {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt += 1) {
    try { return work(); } catch (error) {
      if (!isBusyStoreError(error) || attempt >= 9) throw error;
      Atomics.wait(pause, 0, 0, Math.min(400, 15 * 2 ** attempt));
    }
  }
}

const CHILD_TABLES_SQL = `CREATE TABLE IF NOT EXISTS ${CHILD_RUN_TABLE} (
    child_run_id TEXT NOT NULL PRIMARY KEY, workflow_id TEXT NOT NULL, parent_run_id TEXT NOT NULL, node_id TEXT NOT NULL,
    item_index INTEGER, checkpoints_json TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS ${CHILD_RUN_TABLE}_parent ON ${CHILD_RUN_TABLE} (parent_run_id);
  CREATE TABLE IF NOT EXISTS ${CHILD_LINK_TABLE} (
    parent_run_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, node_id TEXT NOT NULL, item_index INTEGER NOT NULL, child_run_id TEXT NOT NULL,
    PRIMARY KEY (parent_run_id, checkpoint_id, node_id, item_index)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS ${CHILD_LINK_TABLE}_by_child ON ${CHILD_LINK_TABLE} (child_run_id);
  CREATE TABLE IF NOT EXISTS ${CHILD_ITEM_TABLE} (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, child_run_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, checkpoint_json TEXT NOT NULL,
    UNIQUE (child_run_id, checkpoint_id)
  )`;

/**
 * Creates the child checkpoint tables when they are missing: a store file from before them gets them on its next open. Several
 * processes may open one fresh file at once, so the creation is one exclusive transaction that waits while another holds the lock
 * (outside a transaction the caller already holds), and nothing is written once the tables exist.
 */
export function createChildCheckpointTables(db: WorkflowChildCheckpointDatabase): void {
  const names = [CHILD_RUN_TABLE, CHILD_LINK_TABLE, CHILD_ITEM_TABLE, `${CHILD_LINK_TABLE}_by_child`];
  const complete = (): boolean => retryWhileBusy(() => {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE name IN (?, ?, ?, ?)").all(...(names as never[])) as Array<{ name: string }>;
    return rows.length === names.length;
  });
  if (complete()) return;
  const inTransaction = (db as { isTransaction?: boolean }).isTransaction === true;
  retryWhileBusy(() => {
    if (inTransaction) { db.exec(CHILD_TABLES_SQL); return; }
    db.exec("BEGIN IMMEDIATE");
    try { db.exec(CHILD_TABLES_SQL); db.exec("COMMIT"); } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* the transaction did not start, or is already over */ }
      throw error;
    }
  });
}

/**
 * Deletes the entries of a run's child runs, and of theirs in turn, and the links of the run and of those children, except the
 * child runs another run still links to and the child runs below them (see the in-memory store). It writes inside whatever
 * transaction the connection holds, so a caller that deletes the run itself in one transaction deletes these with it. A
 * connection with no child checkpoint tables is left alone.
 */
export function deleteChildCheckpointRows(db: WorkflowChildCheckpointDatabase, runId: string): void {
  const present = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(CHILD_RUN_TABLE as never);
  if (present === undefined || present === null) return;
  deleteRowsOf(db, [runId], readChildGraph(db));
}

interface ChildGraph {
  readonly parentOf: Map<string, string>;
  readonly under: Map<string, string[]>;
  readonly linksOf: Map<string, string[]>;
  readonly linkedFrom: Map<string, string[]>;
}

/** Every entry's parent and every link, read once; the passes over them are in memory. */
function readChildGraph(db: WorkflowChildCheckpointDatabase): ChildGraph {
  const parentOf = new Map<string, string>();
  for (const row of db.prepare(`SELECT child_run_id, parent_run_id FROM ${CHILD_RUN_TABLE}`).all() as Array<{ child_run_id: string; parent_run_id: string }>) parentOf.set(row.child_run_id, row.parent_run_id);
  const linksOf = new Map<string, string[]>();
  const linkedFrom = new Map<string, string[]>();
  for (const row of db.prepare(`SELECT parent_run_id, child_run_id FROM ${CHILD_LINK_TABLE}`).all() as Array<{ parent_run_id: string; child_run_id: string }>) {
    const out = linksOf.get(row.parent_run_id); if (out === undefined) linksOf.set(row.parent_run_id, [row.child_run_id]); else out.push(row.child_run_id);
    const into = linkedFrom.get(row.child_run_id); if (into === undefined) linkedFrom.set(row.child_run_id, [row.parent_run_id]); else into.push(row.parent_run_id);
  }
  return { parentOf, under: childrenUnder(parentOf), linksOf, linkedFrom };
}

/** How many ids one DELETE names; a longer list goes in batches. */
const DELETE_BATCH = 5_000;

/** Deletes what a delete of all `runIds` at once removes, in batches, from a graph read before. */
function deleteRowsOf(db: WorkflowChildCheckpointDatabase, runIds: readonly string[], graph: ChildGraph): void {
  const doomed = [...childRowsToDeleteFrom(runIds, graph.under, graph.linksOf, graph.linkedFrom, graph.parentOf)];
  const owners = [...new Set([...runIds, ...doomed])];
  const hasItems = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(CHILD_ITEM_TABLE as never) !== undefined;
  const batches = <T>(list: readonly T[]): T[][] => {
    const out: T[][] = [];
    for (let at = 0; at < list.length; at += DELETE_BATCH) out.push(list.slice(at, at + DELETE_BATCH));
    return out;
  };
  for (const batch of batches(owners)) {
    db.prepare(`DELETE FROM ${CHILD_LINK_TABLE} WHERE parent_run_id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(batch) as never);
  }
  for (const batch of batches(doomed)) {
    const ids = JSON.stringify(batch);
    db.prepare(`DELETE FROM ${CHILD_RUN_TABLE} WHERE child_run_id IN (SELECT value FROM json_each(?))`).run(ids as never);
    if (hasItems) db.prepare(`DELETE FROM ${CHILD_ITEM_TABLE} WHERE child_run_id IN (SELECT value FROM json_each(?))`).run(ids as never);
  }
}

/**
 * Deletes the child rows no run reaches: entries and links hanging under an id that `isRun` does not name (a run that was deleted
 * while an attempt kept writing, or a link written before its child's entry), unless a live run's record still names one of the child
 * runs below it (an older store keyed a continued run's rows by its attempt). `namedAmong`, when given, answers that for a list of ids
 * in one call; otherwise `isNamed` is asked for each id. The entries and links are read once, the rows to delete are worked out in one
 * pass and deleted in batches. Returns how many entries went.
 */
export function sweepUnreachableChildRows(
  db: WorkflowChildCheckpointDatabase,
  live: {
    readonly isRun: (id: string) => boolean;
    readonly isNamed: (childRunId: string) => boolean;
    readonly namedAmong?: (childRunIds: readonly string[]) => ReadonlySet<string>;
  }
): number {
  const present = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(CHILD_RUN_TABLE as never);
  if (present === undefined || present === null) return 0;
  const graph = readChildGraph(db);
  const before = graph.parentOf.size;
  const roots = new Set<string>();
  for (const parent of graph.parentOf.values()) if (!graph.parentOf.has(parent)) roots.add(parent);
  for (const parent of graph.linksOf.keys()) if (!graph.parentOf.has(parent)) roots.add(parent);
  const candidates = [...roots].filter((root) => !live.isRun(root));
  const below = (root: string): string[] => [...(graph.under.get(root) ?? []), ...(graph.linksOf.get(root) ?? [])];
  const ids = new Set<string>();
  for (const root of candidates) for (const id of below(root)) ids.add(id);
  const named = live.namedAmong !== undefined ? live.namedAmong([...ids]) : new Set([...ids].filter((id) => live.isNamed(id)));
  const going = candidates.filter((root) => !below(root).some((id) => named.has(id)));
  if (going.length === 0) return 0;
  // Its own savepoint: outside a retention pass a failure part-way leaves every row where it was, inside one it joins that pass's transaction.
  db.exec("SAVEPOINT omega_child_row_sweep");
  try {
    deleteRowsOf(db, going, graph);
  } catch (error) {
    // The delete's own error is the one that is thrown. A rollback or a release that fails too is said, by its code only (its text can hold a value).
    const codeOf = (failure: unknown): string => typeof (failure as { code?: unknown } | null)?.code === "string" ? (failure as { code: string }).code : "unknown";
    let rolledBack = false;
    try {
      db.exec("ROLLBACK TO omega_child_row_sweep");
      rolledBack = true;
      db.exec("RELEASE omega_child_row_sweep");
    } catch (failure) {
      console.warn(rolledBack
        ? `The child row sweep rolled back its deletes but could not release its savepoint (${codeOf(failure)}); the rows are restored and the savepoint was left open.`
        : `The child row sweep could not roll back its savepoint (${codeOf(failure)}); rows it had deleted may be missing.`);
    }
    throw error;
  }
  db.exec("RELEASE omega_child_row_sweep");
  const after = db.prepare(`SELECT COUNT(*) AS count FROM ${CHILD_RUN_TABLE}`).get() as { count?: unknown } | undefined;
  return before - Number(after?.count ?? 0);
}

/**
 * A child checkpoint store in a SQLite database: a table keyed by child run id, one row for each checkpoint a running child
 * appends, and one of parent-checkpoint links. Studio opens it on its own store connection, so the entries share the file, the
 * retention and the run deletion of the runs they belong to. `location` names the database file for a process that opens the
 * same file itself (a worker); it is absent for a database with no file.
 */
export class SqliteWorkflowChildCheckpointStore implements WorkflowChildCheckpointStore {
  readonly location: string | undefined;

  constructor(private readonly db: WorkflowChildCheckpointDatabase, options: { readonly location?: string } = {}) {
    this.location = options.location;
    createChildCheckpointTables(db);
  }

  async recordChild(entry: WorkflowChildCheckpointEntry): Promise<void> {
    checkItemIndex(entry.itemIndex);
    this.db.prepare(`INSERT OR REPLACE INTO ${CHILD_RUN_TABLE} (child_run_id, workflow_id, parent_run_id, node_id, item_index, checkpoints_json) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(entry.childRunId as never, entry.workflowId as never, entry.parentRunId as never, entry.nodeId as never,
        (entry.itemIndex ?? null) as never, JSON.stringify(entry.checkpoints) as never);
    // The whole list now in the entry holds what was appended.
    this.db.prepare(`DELETE FROM ${CHILD_ITEM_TABLE} WHERE child_run_id = ?`).run(entry.childRunId as never);
  }

  async appendChildCheckpoints(entry: Omit<WorkflowChildCheckpointEntry, "checkpoints">, checkpoints: readonly AgentWorkflowCheckpoint[]): Promise<void> {
    checkItemIndex(entry.itemIndex);
    this.db.prepare(`INSERT OR IGNORE INTO ${CHILD_RUN_TABLE} (child_run_id, workflow_id, parent_run_id, node_id, item_index, checkpoints_json) VALUES (?, ?, ?, ?, ?, '[]')`)
      .run(entry.childRunId as never, entry.workflowId as never, entry.parentRunId as never, entry.nodeId as never, (entry.itemIndex ?? null) as never);
    const insert = this.db.prepare(`INSERT OR IGNORE INTO ${CHILD_ITEM_TABLE} (child_run_id, checkpoint_id, checkpoint_json) VALUES (?, ?, ?)`);
    for (const item of checkpoints) insert.run(entry.childRunId as never, item.id as never, JSON.stringify(item) as never);
  }

  async linkCheckpoints(parentRunId: string, checkpoints: readonly { readonly checkpointId: string; readonly links: readonly WorkflowChildCheckpointLink[] }[]): Promise<void> {
    for (const { links } of checkpoints) for (const link of links) checkItemIndex(link.itemIndex);
    const insert = this.db.prepare(`INSERT OR REPLACE INTO ${CHILD_LINK_TABLE} (parent_run_id, checkpoint_id, node_id, item_index, child_run_id) VALUES (?, ?, ?, ?, ?)`);
    for (const { checkpointId, links } of checkpoints) {
      for (const link of links) insert.run(parentRunId as never, checkpointId as never, link.nodeId as never, canonicalItem(link.itemIndex) as never, link.childRunId as never);
    }
  }

  async childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]> {
    const row = this.db.prepare(`SELECT checkpoints_json FROM ${CHILD_RUN_TABLE} WHERE child_run_id = ?`).get(childRunId as never) as { checkpoints_json?: unknown } | undefined;
    const whole = typeof row?.checkpoints_json === "string" ? JSON.parse(row.checkpoints_json) as AgentWorkflowCheckpoint[] : [];
    const appended = this.db.prepare(`SELECT checkpoint_json FROM ${CHILD_ITEM_TABLE} WHERE child_run_id = ? ORDER BY seq`).all(childRunId as never) as Array<{ checkpoint_json: string }>;
    if (appended.length === 0) return whole;
    const held = new Set(whole.map((item) => item.id));
    return [...whole, ...appended.map((item) => JSON.parse(item.checkpoint_json) as AgentWorkflowCheckpoint).filter((item) => !held.has(item.id))];
  }

  async childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined> {
    const item = canonicalItem(itemIndex);
    if (item === undefined) return undefined;
    const row = this.db.prepare(`SELECT child_run_id FROM ${CHILD_LINK_TABLE} WHERE parent_run_id = ? AND checkpoint_id = ? AND node_id = ? AND item_index = ?`)
      .get(parentRunId as never, parentCheckpointId as never, nodeId as never, item as never) as { child_run_id?: unknown } | undefined;
    return typeof row?.child_run_id === "string" ? row.child_run_id : undefined;
  }

  async deleteRun(runId: string): Promise<void> {
    // A savepoint makes the delete all-or-nothing whether or not the caller holds a transaction.
    this.db.exec("SAVEPOINT omega_child_checkpoint_delete");
    try {
      deleteChildCheckpointRows(this.db, runId);
      this.db.exec("RELEASE omega_child_checkpoint_delete");
    } catch (error) {
      this.db.exec("ROLLBACK TO omega_child_checkpoint_delete");
      this.db.exec("RELEASE omega_child_checkpoint_delete");
      throw error;
    }
  }

  async size(): Promise<number> {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM ${CHILD_RUN_TABLE}`).get() as { count?: unknown } | undefined;
    return Number(row?.count ?? 0);
  }
}

/**
 * The child runs a checkpoint's step records hold, by node and item, for {@link WorkflowChildCheckpointStore.linkCheckpoints}. A child run
 * whose item index is not a whole number of 0 or more is left out and `onSkipped` is called for it.
 */
export function checkpointChildLinks(checkpoint: AgentWorkflowCheckpoint, onSkipped?: () => void): WorkflowChildCheckpointLink[] {
  const steps = (checkpoint.state as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return [];
  const links: WorkflowChildCheckpointLink[] = [];
  for (const step of steps as unknown[]) {
    if (step === null || typeof step !== "object") continue;
    const record = step as { nodeId?: unknown; childRuns?: unknown };
    if (typeof record.nodeId !== "string" || !Array.isArray(record.childRuns)) continue;
    for (const child of record.childRuns as unknown[]) {
      if (child === null || typeof child !== "object") continue;
      const { runId, index } = child as { runId?: unknown; index?: unknown };
      if (typeof runId !== "string") continue;
      if (index !== undefined && index !== null && !isItemIndex(index)) {
        // The caller says so (once, without the value: it came from a saved record).
        onSkipped?.();
        continue;
      }
      links.push({ nodeId: record.nodeId, ...(typeof index === "number" ? { itemIndex: index } : {}), childRunId: runId });
    }
  }
  return links;
}

/** `earlier` followed by the checkpoints of `later` it does not already hold, by id. */
export function mergeChildCheckpoints(earlier: readonly AgentWorkflowCheckpoint[], later: readonly AgentWorkflowCheckpoint[]): AgentWorkflowCheckpoint[] {
  const seen = new Set(earlier.map((checkpoint) => checkpoint.id));
  return [...earlier, ...later.filter((checkpoint) => !seen.has(checkpoint.id))];
}
