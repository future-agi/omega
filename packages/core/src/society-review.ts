/**
 * The review of a finished society's changes, one member at a time.
 *
 * A run whose members worked in copies leaves one staging copy with everybody's merged changes. A review record beside
 * that copy (`review.json`) says who changed which path and how far each result was checked, so a person can accept or
 * reject each member's result later, from any process: the terminal and Studio decide on the same record.
 *
 * What a decision does to the workspace:
 *   - a path is applied once every member that changed it is accepted;
 *   - a path that a rejected member changed is never applied;
 *   - a path that somebody undecided changed waits;
 *   - a path that changed in the workspace since the run keeps what the workspace has.
 *
 * @module society-review
 */
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { writeFileAtomicSync } from "./atomic-json-file.js";
import { withFileLock } from "./file-lock.js";
import type { SocietyRunResult } from "./society-runtime.js";
import type { NodeResult } from "./society-tree.js";
import {
  mergeSocietyWorkDirectoryCopies,
  removeSocietyWorkDirectoryCopy,
  resolveSocietyMemberWorkDirectoryOptions,
  sameSocietyWorkDirectoryEntry,
  snapshotSocietyWorkDirectory,
  type ResolvedSocietyMemberWorkDirectoryOptions,
  type SocietyWorkDirectoryChange,
  type SocietyWorkDirectoryMergeFailure,
  type SocietyWorkDirectorySnapshotEntry,
} from "./society-work-directory.js";

/** The protocol tag of a review record. */
export const SOCIETY_REVIEW_PROTOCOL = "omega-society-review/v1" as const;
/** The folder of a workspace that holds the member copies of its society runs. */
export const SOCIETY_REVIEW_DIRECTORY = ".omega/society-copies";
/** The entry for changes that belong to no single member's copy: a member that worked alone, or the joining step. */
export const SOCIETY_REVIEW_SHARED_ENTRY = "$shared";

const REVIEW_FILE = "review.json";
const ROLLUP_MAX_CHARS = 280;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** How far a member's result was checked. */
export type SocietyReviewVerdict = "failed" | "unverified" | "verified";
/** What a person decided about a member's result. */
export type SocietyReviewDecision = "pending" | "accepted" | "rejected";

/** One member's result in a review. */
export interface SocietyReviewEntry {
  /** The part's id, unique in the run: `<node id>/<subtask id>`, or {@link SOCIETY_REVIEW_SHARED_ENTRY}. */
  readonly id: string;
  /** The member that worked on the part. */
  readonly memberId: string;
  /** How far the result was checked. Only `verified` results can be accepted together. */
  readonly verdict: SocietyReviewVerdict;
  /** What a person decided. */
  readonly decision: SocietyReviewDecision;
  /** One line about the result: what the part was, or why it did not finish. */
  readonly rollup: string;
  /** The paths this result changed in the staged copy. */
  readonly changes: readonly SocietyWorkDirectoryChange[];
}

/** A run's review: its results, failed first, then unverified, then verified. */
export interface SocietyReview {
  /** The run, which is also the name of its folder. */
  readonly runId: string;
  /** When the run ended, as an ISO 8601 time. */
  readonly createdAt: string;
  /** The results in review order. */
  readonly entries: readonly SocietyReviewEntry[];
  /** The paths already applied to the workspace. */
  readonly applied: readonly string[];
}

/** What a decision did. */
export interface SocietyReviewOutcome {
  /** The review after the decision. */
  readonly review: SocietyReview;
  /** The paths this decision applied to the workspace. */
  readonly applied: readonly string[];
  /** Accepted paths that wait, because a member that also changed them is not decided yet. */
  readonly waiting: readonly string[];
  /** Accepted paths that are never applied, because a rejected member also changed them. */
  readonly withheld: readonly string[];
  /** Accepted paths that could not be applied, with why; the workspace keeps what it had. */
  readonly notApplied: readonly SocietyWorkDirectoryMergeFailure[];
  /** Whether the run's folder is still there. It is removed once every result is accepted and applied. */
  readonly kept: boolean;
}

/** Why a review could not be read or decided. */
export type SocietyReviewErrorCode =
  "not_found" | "invalid_request" | "already_decided" | "staged_copy_changed";

/** A review that cannot be read, or a decision that was refused. Nothing was applied. */
export class SocietyReviewError extends Error {
  /** What was wrong. */
  readonly code: SocietyReviewErrorCode;

  /** @param code - What was wrong. @param message - The same in words. */
  constructor(code: SocietyReviewErrorCode, message: string) {
    super(message);
    this.name = "SocietyReviewError";
    this.code = code;
  }
}

interface StagedChange {
  readonly path: string;
  /** What the workspace held when the run started; null when there was nothing. */
  readonly before: SocietyWorkDirectorySnapshotEntry | null;
  /** What the staged copy holds; null when the run deleted it. */
  readonly after: SocietyWorkDirectorySnapshotEntry | null;
}

interface ReviewRecord extends SocietyReview {
  readonly protocol: typeof SOCIETY_REVIEW_PROTOCOL;
  readonly staged: readonly StagedChange[];
  /** The folder holds more than the staged copy, such as both versions of a conflict: it is never removed. */
  readonly holdsMore: boolean;
  readonly options: {
    readonly skipNames: readonly string[];
    readonly ignoreNames: readonly string[];
    readonly maxBytes: number;
    readonly maxFiles: number;
  };
}

const VERDICT_ORDER: Readonly<Record<SocietyReviewVerdict, number>> = {
  failed: 0,
  unverified: 1,
  verified: 2,
};

/** Orders results by how much they need a person: failed, then unverified, then verified. Equal ones keep their order. */
export function orderSocietyReviewEntries<T extends { readonly verdict: SocietyReviewVerdict }>(
  entries: readonly T[],
): T[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort(
      (left, right) =>
        VERDICT_ORDER[left.entry.verdict] - VERDICT_ORDER[right.entry.verdict] ||
        left.index - right.index,
    )
    .map(({ entry }) => entry);
}

/** The results "accept verified" takes: verified and still undecided, never a failed or unverified one. */
export function verifiedSocietyReviewIds(review: Pick<SocietyReview, "entries">): string[] {
  return review.entries
    .filter((entry) => entry.verdict === "verified" && entry.decision === "pending")
    .map((entry) => entry.id);
}

function oneLine(text: string): string {
  // A member wrote it, and a terminal shows it.
  const line = stripVTControlCharacters(text)
    .replace(/\s+/gu, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();
  return line.length <= ROLLUP_MAX_CHARS ? line : `${line.slice(0, ROLLUP_MAX_CHARS - 1)}…`;
}

/** The results of every society in a finished tree, with the paths each member's copy brought in. */
export function societyReviewEntriesOf(
  root: Pick<NodeResult, "runResult" | "subResults">,
  rootNodeId: string,
): SocietyReviewEntry[] {
  const entries: SocietyReviewEntry[] = [];
  const visit = (node: Pick<NodeResult, "runResult" | "subResults">, nodeId: string): void => {
    entries.push(...entriesOfRun(node.runResult, nodeId));
    for (const [childId, child] of node.subResults) visit(child, childId);
  };
  visit(root, rootNodeId);
  return orderSocietyReviewEntries(entries);
}

function entriesOfRun(run: SocietyRunResult, nodeId: string): SocietyReviewEntry[] {
  const merges = run.workDirectory?.merges ?? [];
  return (run.subtaskExecution ?? []).map((part) => {
    const receipt = run.criterionVerificationReceipts
      ?.filter((item) => item.subtaskId === part.subtaskId)
      .reduce<{ attempt: number; status: string } | undefined>(
        (latest, item) => (latest === undefined || item.attempt >= latest.attempt ? item : latest),
        undefined,
      );
    const verdict: SocietyReviewVerdict =
      part.state !== "done" ? "failed" : receipt?.status === "verified" ? "verified" : "unverified";
    const changes = new Map<string, SocietyWorkDirectoryChange>();
    for (const merge of merges)
      if (merge.subtaskId === part.subtaskId)
        for (const change of merge.merged) changes.set(change.path, change);
    return {
      id: `${nodeId}/${part.subtaskId}`,
      memberId: part.assignee,
      verdict,
      decision: "pending" as const,
      rollup: oneLine(
        verdict === "failed"
          ? `${part.subtaskId}: ${part.failReason ?? "it did not finish"}`
          : part.subtaskId,
      ),
      changes: [...changes.values()],
    };
  });
}

function changeOf({ before, after }: StagedChange): SocietyWorkDirectoryChange["change"] {
  return before === null ? "added" : after === null ? "deleted" : "changed";
}

/**
 * Writes the review of a run beside its staged copy (`<runDirectory>/root`). Only paths that really differ between the
 * run's start and the staged copy are kept, and a path that no member's copy accounts for goes to
 * {@link SOCIETY_REVIEW_SHARED_ENTRY}, so every staged change belongs to somebody a person can decide about.
 *
 * @returns The review, or undefined when nothing differs.
 */
export function writeSocietyReview(input: {
  readonly runDirectory: string;
  readonly runId: string;
  readonly entries: readonly SocietyReviewEntry[];
  readonly before: ReadonlyMap<string, SocietyWorkDirectorySnapshotEntry>;
  readonly after: ReadonlyMap<string, SocietyWorkDirectorySnapshotEntry>;
  readonly options: ResolvedSocietyMemberWorkDirectoryOptions;
  /** The folder also holds work that is nowhere else, such as both versions of a conflict. */
  readonly holdsMore?: boolean;
  readonly now?: () => Date;
}): SocietyReview | undefined {
  const staged: StagedChange[] = [];
  for (const path of new Set([...input.before.keys(), ...input.after.keys()])) {
    const before = input.before.get(path),
      after = input.after.get(path);
    if (!sameSocietyWorkDirectoryEntry(before, after))
      staged.push({ path, before: before ?? null, after: after ?? null });
  }
  if (staged.length === 0) return undefined;
  staged.sort((left, right) => (left.path < right.path ? -1 : 1));
  const byPath = new Map(staged.map((change) => [change.path, change]));
  const owned = new Set<string>();
  const entries = input.entries.map((entry) => ({
    ...entry,
    changes: entry.changes.flatMap(({ path }) => {
      const change = byPath.get(path);
      if (change === undefined) return [];
      owned.add(path);
      return [{ path, change: changeOf(change) }];
    }),
  }));
  const shared = staged.filter((change) => !owned.has(change.path));
  if (shared.length > 0)
    entries.push({
      id: SOCIETY_REVIEW_SHARED_ENTRY,
      memberId: "the team",
      verdict: "unverified",
      decision: "pending",
      rollup:
        "Changes made outside a member's own copy: by a member that worked alone, or when the parts were joined.",
      changes: shared.map((change) => ({ path: change.path, change: changeOf(change) })),
    });
  const record: ReviewRecord = {
    protocol: SOCIETY_REVIEW_PROTOCOL,
    runId: input.runId,
    createdAt: (input.now?.() ?? new Date()).toISOString(),
    entries: orderSocietyReviewEntries(entries),
    applied: [],
    staged,
    holdsMore: input.holdsMore === true,
    options: {
      skipNames: [...input.options.skipNames],
      ignoreNames: [...input.options.ignoreNames],
      maxBytes: input.options.maxBytes,
      maxFiles: input.options.maxFiles,
    },
  };
  writeRecord(input.runDirectory, record);
  return publicReview(record);
}

function writeRecord(runDirectory: string, record: ReviewRecord): void {
  writeFileAtomicSync(join(runDirectory, REVIEW_FILE), `${JSON.stringify(record)}\n`);
}

function publicReview({ runId, createdAt, entries, applied }: ReviewRecord): SocietyReview {
  return { runId, createdAt, entries, applied };
}

/** Where a workspace's reviews are, and which one. */
export interface SocietyReviewLocation {
  readonly workspaceRoot: string;
  /** The folder of the runs' copies. Default {@link SOCIETY_REVIEW_DIRECTORY} in the workspace. */
  readonly copiesDirectory?: string;
}

function copiesDirectoryOf(location: SocietyReviewLocation): string {
  return resolvePath(location.workspaceRoot, location.copiesDirectory ?? SOCIETY_REVIEW_DIRECTORY);
}

function runDirectoryOf(location: SocietyReviewLocation, runId: string): string {
  if (!RUN_ID.test(runId))
    throw new SocietyReviewError("not_found", `There is no review ${JSON.stringify(runId)}.`);
  return join(copiesDirectoryOf(location), runId);
}

/** The reviews of a workspace that still wait for a decision, newest first. A folder without a readable one is left out. */
export async function listSocietyReviews(
  location: SocietyReviewLocation,
): Promise<SocietyReview[]> {
  const names = await readdir(copiesDirectoryOf(location)).catch(() => [] as string[]);
  const reviews = await Promise.all(
    names
      .filter((name) => RUN_ID.test(name))
      .map((runId) => readSocietyReview(location, runId).catch(() => undefined)),
  );
  return reviews
    .filter((review) => review !== undefined)
    .filter((review) => review.entries.some((entry) => entry.decision === "pending"))
    .sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1));
}

/** One run's review. @throws SocietyReviewError - `not_found` when the run has none. */
export async function readSocietyReview(
  location: SocietyReviewLocation,
  runId: string,
): Promise<SocietyReview> {
  return publicReview(await readRecord(runDirectoryOf(location, runId), runId));
}

async function readRecord(runDirectory: string, runId: string): Promise<ReviewRecord> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(runDirectory, REVIEW_FILE), "utf8"));
  } catch {
    throw new SocietyReviewError("not_found", `There is no review ${JSON.stringify(runId)}.`);
  }
  if (!isRecord(value, runId))
    throw new SocietyReviewError(
      "not_found",
      `The review of ${JSON.stringify(runId)} cannot be read.`,
    );
  return value;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const areTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** A path inside the workspace: the record is a file that anything on this computer can write. */
function isInside(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path !== "" &&
    !path.includes("\0") &&
    !path.includes("\\") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function isEntry(value: unknown): value is SocietyWorkDirectorySnapshotEntry | null {
  if (value === null) return true;
  if (!isObject(value)) return false;
  if (value.kind === "file")
    return typeof value.sha256 === "string" && Number.isSafeInteger(value.mode);
  return (
    value.kind === "directory" || (value.kind === "symlink" && typeof value.target === "string")
  );
}

function isRecord(value: unknown, runId: string): value is ReviewRecord {
  if (!isObject(value) || value.protocol !== SOCIETY_REVIEW_PROTOCOL || value.runId !== runId)
    return false;
  const { entries, staged, options } = value;
  return (
    typeof value.createdAt === "string" &&
    typeof value.holdsMore === "boolean" &&
    areTexts(value.applied) &&
    isObject(options) &&
    areTexts(options.skipNames) &&
    areTexts(options.ignoreNames) &&
    Number.isSafeInteger(options.maxBytes) &&
    Number.isSafeInteger(options.maxFiles) &&
    Array.isArray(staged) &&
    staged.every(
      (change) =>
        isObject(change) &&
        isInside(change.path) &&
        isEntry(change.before) &&
        isEntry(change.after),
    ) &&
    Array.isArray(entries) &&
    entries.every(
      (entry) =>
        isObject(entry) &&
        typeof entry.id === "string" &&
        typeof entry.memberId === "string" &&
        typeof entry.rollup === "string" &&
        ["failed", "unverified", "verified"].includes(entry.verdict as string) &&
        ["pending", "accepted", "rejected"].includes(entry.decision as string) &&
        Array.isArray(entry.changes) &&
        entry.changes.every((change) => isObject(change) && isInside(change.path)),
    )
  );
}

/** Which results to accept and which to reject. */
export interface SocietyReviewDecisions {
  readonly accept?: readonly string[];
  readonly reject?: readonly string[];
  /** Also accept every verified result that is still undecided. It never takes a failed or unverified one. */
  readonly acceptVerified?: boolean;
}

function decided(record: ReviewRecord, decisions: SocietyReviewDecisions): SocietyReviewEntry[] {
  const accept = new Set(decisions.accept ?? []),
    reject = new Set(decisions.reject ?? []);
  const known = new Set(record.entries.map((entry) => entry.id));
  for (const id of [...accept, ...reject]) {
    if (!known.has(id))
      throw new SocietyReviewError(
        "invalid_request",
        `The review has no result ${JSON.stringify(id)}.`,
      );
    if (accept.has(id) && reject.has(id))
      throw new SocietyReviewError(
        "invalid_request",
        `${JSON.stringify(id)} is both accepted and rejected.`,
      );
  }
  if (decisions.acceptVerified === true)
    for (const id of verifiedSocietyReviewIds(record)) if (!reject.has(id)) accept.add(id);
  return record.entries.map((entry) => {
    const decision = accept.has(entry.id)
      ? "accepted"
      : reject.has(entry.id)
        ? "rejected"
        : undefined;
    if (decision === undefined || decision === entry.decision) return entry;
    if (entry.decision !== "pending")
      throw new SocietyReviewError(
        "already_decided",
        `${JSON.stringify(entry.id)} is already ${entry.decision}.`,
      );
    return { ...entry, decision };
  });
}

/** Sorts the staged paths that are not applied yet by what the decisions say about them. */
function sortPaths(record: ReviewRecord, entries: readonly SocietyReviewEntry[]) {
  const decisions = new Map<string, Set<SocietyReviewDecision>>();
  for (const entry of entries)
    for (const { path } of entry.changes)
      decisions.set(path, (decisions.get(path) ?? new Set()).add(entry.decision));
  const applied = new Set(record.applied);
  const staged = new Map(record.staged.map((change) => [change.path, change]));
  const ready = new Set<string>(),
    waiting: string[] = [],
    withheld: string[] = [];
  for (const { path } of record.staged) {
    const by = decisions.get(path);
    if (by === undefined || applied.has(path) || !by.has("accepted")) continue;
    if (by.has("rejected")) withheld.push(path);
    else if (by.has("pending")) waiting.push(path);
    else ready.add(path);
  }
  // A new file needs its new folder, whoever made that folder.
  for (const path of [...ready])
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
      const parent = staged.get(path.slice(0, at));
      if (
        parent?.before === null &&
        parent.after?.kind === "directory" &&
        !applied.has(parent.path)
      )
        ready.add(parent.path);
    }
  // A folder goes only together with everything that the run deleted or left in it.
  for (const path of [...ready]) {
    const change = staged.get(path)!;
    if (change.before?.kind !== "directory" || change.after !== null) continue;
    const held = record.staged.some(
      (other) =>
        other.path.startsWith(`${path}/`) && !ready.has(other.path) && !applied.has(other.path),
    );
    if (held) {
      ready.delete(path);
      waiting.push(path);
    }
  }
  return { ready, waiting, withheld };
}

/**
 * Accepts and rejects results of a run, and applies to the workspace what the decisions allow. A decision is final: the
 * same one again changes nothing, the opposite one is refused. Decisions of several processes take turns.
 *
 * @throws SocietyReviewError - When the run has no review, an id is unknown or decided otherwise, or the staged copy
 * changed since the run ended. Nothing is applied and nothing is decided then.
 */
export async function decideSocietyReview(
  location: SocietyReviewLocation,
  runId: string,
  decisions: SocietyReviewDecisions,
): Promise<SocietyReviewOutcome> {
  const runDirectory = runDirectoryOf(location, runId);
  await readRecord(runDirectory, runId); // before the lock, which needs the folder
  const locks = join(copiesDirectoryOf(location), ".locks");
  await mkdir(locks, { recursive: true });
  return withFileLock(
    join(locks, `${runId}.lock`),
    async () => {
      const record = await readRecord(runDirectory, runId);
      const entries = decided(record, decisions);
      const { ready, waiting, withheld } = sortPaths(record, entries);
      const merge = await applyPaths(
        resolvePath(location.workspaceRoot),
        runDirectory,
        record,
        ready,
      );
      const next: ReviewRecord = {
        ...record,
        entries,
        applied: [...new Set([...record.applied, ...merge.applied])].sort(),
      };
      writeRecord(runDirectory, next);
      const done =
        !record.holdsMore &&
        entries.every((entry) => entry.decision === "accepted") &&
        next.applied.length === record.staged.length;
      if (done) await removeSocietyWorkDirectoryCopy({ path: runDirectory, given: new Map() });
      return {
        review: publicReview(next),
        applied: merge.applied,
        waiting: waiting.sort(),
        withheld,
        notApplied: merge.notApplied,
        kept: !done,
      };
    },
    // Applying a large copy takes longer than a small file's update.
    { timeoutMs: 30_000, staleMs: 15 * 60_000 },
  );
}

async function applyPaths(
  workspaceRoot: string,
  runDirectory: string,
  record: ReviewRecord,
  ready: ReadonlySet<string>,
): Promise<{
  readonly applied: string[];
  readonly notApplied: SocietyWorkDirectoryMergeFailure[];
}> {
  const stagingRoot = join(runDirectory, "root");
  const options = resolveSocietyMemberWorkDirectoryOptions({
    parentDirectory: runDirectory,
    ...record.options,
  });
  if (ready.size === 0) return { applied: [], notApplied: [] };
  const staged = await snapshotSocietyWorkDirectory(stagingRoot, options).catch(() => undefined);
  const changed =
    staged === undefined
      ? record.staged[0]
      : record.staged.find(
          (change) =>
            !sameSocietyWorkDirectoryEntry(
              staged.entries.get(change.path),
              change.after ?? undefined,
            ),
        );
  if (staged === undefined || changed !== undefined)
    throw new SocietyReviewError(
      "staged_copy_changed",
      `The staged copy at ${stagingRoot} changed after the run ended, so nothing was applied.`,
    );
  // The merge takes what differs from its snapshot: every path that is not ready is given as it is staged.
  const base = new Map(staged.entries);
  for (const { path, before } of record.staged) {
    if (!ready.has(path)) continue;
    if (before === null) base.delete(path);
    else base.set(path, before);
  }
  const outcome = await mergeSocietyWorkDirectoryCopies({
    snapshot: { root: workspaceRoot, entries: base, skipped: staged.skipped },
    copies: [
      {
        subtaskId: "review",
        memberId: "reviewer",
        copy: { path: stagingRoot, given: new Map() },
        expected: staged,
      },
    ],
    waveIndex: 0,
    options,
  });
  const result = outcome.merges[0];
  const failed = (result?.failed ?? []).filter((failure) => failure.neverMerged !== true);
  return {
    applied: (result?.merged ?? []).map((change) => change.path).sort(),
    notApplied: [
      ...outcome.conflicts.map((conflict) => ({
        path: conflict.path,
        reason:
          conflict.underConflict === undefined
            ? "it changed in your workspace since the run started"
            : `it is under ${conflict.underConflict}, which changed in your workspace since the run started`,
      })),
      ...failed,
      ...(result?.notMerged === undefined
        ? []
        : [...ready].map((path) => ({ path, reason: result.notMerged! }))),
    ],
  };
}
