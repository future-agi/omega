/**
 * The review of a finished society's changes, one member at a time.
 *
 * A run whose members worked in copies leaves one staging copy with everybody's merged changes. A review record beside
 * that copy (`review.json`) says who changed which path and how far each result was checked, so a person can accept or
 * reject each member's result later, from any process: the terminal and Studio decide on the same record.
 *
 * What a decision does to the workspace. The record holds every version of a path, in the order the members made them,
 * and who made each (society-review-recorder.ts):
 *   - a path gets the last version before the first one of a rejected member. That is the accepted member's own version,
 *     also when a rejected member wrote over it later;
 *   - a version that builds on a rejected one is never applied;
 *   - a path waits while a version that would be applied is undecided;
 *   - a path whose versions do not explain what the run left is applied only when everybody who touched it is accepted;
 *   - a path that changed in the workspace since the run keeps what the workspace has.
 *
 * @module society-review
 */
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  symlink,
} from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { writeFileAtomicSync } from "./atomic-json-file.js";
import { withFileLock } from "./file-lock.js";
import { regExpTest } from "./own-fields.js";
import { SOCIETY_REVIEW_VERSIONS, type SocietyReviewSteps } from "./society-review-recorder.js";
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
/** The entry for changes that no member of the plan made, such as those of the step that joins the parts. */
export const SOCIETY_REVIEW_SHARED_ENTRY = "$shared";

const REVIEW_FILE = "review.json";
const ROLLUP_MAX_CHARS = 280;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
/** The largest file read to look for the run's own folder in it. */
const FOLDER_SCAN_MAX_BYTES = 1_048_576;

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
  /** The paths this result changed. */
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
  /** Paths of which an accepted version is never applied, because it builds on a rejected member's. */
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

interface PathVersion {
  /** The results that made it. All of them have to be accepted. */
  readonly by: readonly string[];
  /** What the path holds then; null when it is deleted. */
  readonly after: SocietyWorkDirectorySnapshotEntry | null;
}

interface ReviewedPath {
  readonly path: string;
  /** What the workspace held when the run started; null when there was nothing. */
  readonly before: SocietyWorkDirectorySnapshotEntry | null;
  /** Every version since, in order; the last is what the staged copy holds. */
  readonly versions: readonly PathVersion[];
}

interface ReviewRecord extends SocietyReview {
  readonly protocol: typeof SOCIETY_REVIEW_PROTOCOL;
  readonly paths: readonly ReviewedPath[];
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

function changeOf(
  before: SocietyWorkDirectorySnapshotEntry | null,
  after: SocietyWorkDirectorySnapshotEntry | null,
): SocietyWorkDirectoryChange["change"] {
  return before === null ? "added" : after === null ? "deleted" : "changed";
}

const same = (
  left: SocietyWorkDirectorySnapshotEntry | null,
  right: SocietyWorkDirectorySnapshotEntry | null,
): boolean => sameSocietyWorkDirectoryEntry(left ?? undefined, right ?? undefined);

/**
 * The versions of one path from what it was at the start to what the staged copy holds. Steps that follow from one
 * another are one version each. When some step does not fit, or something else wrote the path last, the version the run
 * left belongs to everybody who may have made it.
 */
function versionsOf(input: {
  readonly before: SocietyWorkDirectorySnapshotEntry | null;
  readonly left: SocietyWorkDirectorySnapshotEntry | null;
  readonly steps: SocietyReviewSteps["steps"];
  /** Results whose copy was merged with this path. */
  readonly merged: readonly string[];
  readonly unfinished: readonly string[];
}): readonly PathVersion[] {
  const versions: PathVersion[] = [];
  const explained = new Set(input.steps.flatMap((step) => step.by));
  const strays = new Set(input.merged.filter((id) => !explained.has(id)));
  let earlier = input.before;
  let current = input.before;
  for (const step of input.steps) {
    const last = versions.at(-1);
    if (same(step.before, current)) {
      versions.push({ by: step.by, after: step.after });
      earlier = current;
      current = step.after;
    } else if (last !== undefined && same(step.before, earlier) && same(step.after, current)) {
      // Two members made the same change side by side.
      versions[versions.length - 1] = { ...last, by: [...new Set([...last.by, ...step.by])] };
    } else for (const id of step.by) strays.add(id);
  }
  if (strays.size === 0 && same(current, input.left)) return versions;
  const others = [...input.unfinished, SOCIETY_REVIEW_SHARED_ENTRY];
  if (strays.size === 0) return [...versions, { by: others, after: input.left }];
  if (same(input.before, input.left)) return [];
  const known = input.steps.some((step) => same(step.after, input.left));
  return [
    { by: [...new Set([...explained, ...strays, ...(known ? [] : others)])], after: input.left },
  ];
}

/**
 * Writes the review of a run beside its staged copy (`<runDirectory>/root`), from what its members were recorded to do.
 * Every path that differs between the run's start and the staged copy, and every version a member made of one, belongs
 * to a result a person can decide about. What no member of the plan accounts for goes to
 * {@link SOCIETY_REVIEW_SHARED_ENTRY}.
 *
 * @returns The review, or undefined when no file changed.
 */
export function writeSocietyReview(input: {
  readonly runDirectory: string;
  readonly runId: string;
  /** The results, each with the paths its copy brought in ({@link societyReviewEntriesOf}). */
  readonly entries: readonly SocietyReviewEntry[];
  /** What the members did ({@link SocietyReviewRecorder.finish}). */
  readonly recorded: SocietyReviewSteps;
  readonly before: ReadonlyMap<string, SocietyWorkDirectorySnapshotEntry>;
  readonly after: ReadonlyMap<string, SocietyWorkDirectorySnapshotEntry>;
  readonly options: ResolvedSocietyMemberWorkDirectoryOptions;
  /** The folder also holds work that is nowhere else, such as both versions of a conflict. */
  readonly holdsMore?: boolean;
  readonly now?: () => Date;
}): SocietyReview | undefined {
  const known = new Set(input.entries.map((entry) => entry.id));
  const named = (ids: readonly string[]): readonly string[] => [
    ...new Set(ids.map((id) => (known.has(id) ? id : SOCIETY_REVIEW_SHARED_ENTRY))),
  ];
  const merged = new Map<string, string[]>();
  for (const entry of input.entries)
    for (const { path } of entry.changes) merged.set(path, [...(merged.get(path) ?? []), entry.id]);
  const steps = new Map<string, SocietyReviewSteps["steps"][number][]>();
  for (const step of input.recorded.steps) {
    const by = named(step.by);
    // The copy of a stopped member, or one side of a conflict, never reached the staged copy.
    if (step.copy === true && !by.some((id) => merged.get(step.path)?.includes(id) === true))
      continue;
    steps.set(step.path, [...(steps.get(step.path) ?? []), { ...step, by }]);
  }
  const paths = [...new Set([...input.before.keys(), ...input.after.keys(), ...steps.keys()])]
    .sort()
    .flatMap((path): ReviewedPath[] => {
      const before = input.before.get(path) ?? null,
        left = input.after.get(path) ?? null;
      const made = steps.get(path) ?? [];
      if (made.length === 0 && same(before, left)) return [];
      const versions = versionsOf({
        before,
        left,
        steps: made,
        merged: merged.get(path) ?? [],
        unfinished: named(input.recorded.unfinished),
      });
      return versions.length === 0 ? [] : [{ path, before, versions }];
    });
  if (paths.length === 0) return undefined;
  const changes = new Map<string, SocietyWorkDirectoryChange[]>();
  for (const { path, before, versions } of paths)
    for (const [index, version] of versions.entries())
      for (const id of version.by) {
        const list = changes.get(id) ?? [];
        const change = changeOf(
          versions[index - 1]?.after ?? (index === 0 ? before : null),
          version.after,
        );
        changes.set(id, [...list.filter((item) => item.path !== path), { path, change }]);
      }
  const entries = input.entries.map((entry) => ({
    ...entry,
    changes: changes.get(entry.id) ?? [],
  }));
  const shared = changes.get(SOCIETY_REVIEW_SHARED_ENTRY);
  if (shared !== undefined)
    entries.push({
      id: SOCIETY_REVIEW_SHARED_ENTRY,
      memberId: "the team",
      verdict: "unverified",
      decision: "pending",
      rollup:
        "Changes that no single member accounts for, such as those made when the parts were joined.",
      changes: shared,
    });
  const record: ReviewRecord = {
    protocol: SOCIETY_REVIEW_PROTOCOL,
    runId: input.runId,
    createdAt: (input.now?.() ?? new Date()).toISOString(),
    entries: orderSocietyReviewEntries(entries),
    applied: [],
    paths,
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
  if (!regExpTest(RUN_ID, runId))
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
      .filter((name) => regExpTest(RUN_ID, name))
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

/** Names no review touches, however a file system spells them: git runs what is in the first, Omega trusts the second. */
const CLOSED_NAMES: ReadonlySet<string> = new Set([".git", "git~1", ".omega"]);

function isClosedName(name: string): boolean {
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end -= 1;
  // A name can also carry characters that a file system leaves out, and on Windows a stream after a colon.
  const plain = name
    .slice(0, end)
    .replace(/\p{Cf}/gu, "")
    .toLowerCase()
    .split(":")[0]!;
  return CLOSED_NAMES.has(plain);
}

/** A path inside the workspace: the record is a file that anything on this computer can write. */
function isInside(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path !== "" &&
    !path.includes("\0") &&
    !path.includes("\\") &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== ".." && !isClosedName(part))
  );
}

function isEntry(value: unknown): value is SocietyWorkDirectorySnapshotEntry | null {
  if (value === null) return true;
  if (!isObject(value)) return false;
  if (value.kind === "file")
    return (
      typeof value.sha256 === "string" &&
      regExpTest(/^[0-9a-f]{64}$/u, value.sha256) &&
      Number.isSafeInteger(value.mode)
    );
  return (
    value.kind === "directory" || (value.kind === "symlink" && typeof value.target === "string")
  );
}

function isRecord(value: unknown, runId: string): value is ReviewRecord {
  if (!isObject(value) || value.protocol !== SOCIETY_REVIEW_PROTOCOL || value.runId !== runId)
    return false;
  const { entries, paths, options } = value;
  return (
    typeof value.createdAt === "string" &&
    typeof value.holdsMore === "boolean" &&
    areTexts(value.applied) &&
    isObject(options) &&
    areTexts(options.skipNames) &&
    areTexts(options.ignoreNames) &&
    Number.isSafeInteger(options.maxBytes) &&
    Number.isSafeInteger(options.maxFiles) &&
    Array.isArray(paths) &&
    paths.every(
      (item) =>
        isObject(item) &&
        isInside(item.path) &&
        isEntry(item.before) &&
        Array.isArray(item.versions) &&
        item.versions.length > 0 &&
        item.versions.every(
          (version) =>
            isObject(version) &&
            areTexts(version.by) &&
            version.by.length > 0 &&
            isEntry(version.after),
        ),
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

type Target = SocietyWorkDirectorySnapshotEntry | null;

interface SortedPaths {
  /** What each path that can be applied gets. */
  readonly ready: Map<string, Target>;
  readonly waiting: readonly string[];
  readonly withheld: readonly string[];
}

/** Sorts the paths that are not applied yet by what the decisions say about their versions. */
function sortPaths(record: ReviewRecord, entries: readonly SocietyReviewEntry[]): SortedPaths {
  const decisions = new Map(entries.map((entry) => [entry.id, entry.decision]));
  const decisionOf = ({ by }: PathVersion): SocietyReviewDecision => {
    const all = by.map((id) => decisions.get(id) ?? "pending");
    return all.includes("rejected") ? "rejected" : all.includes("pending") ? "pending" : "accepted";
  };
  const applied = new Set(record.applied);
  const ready = new Map<string, Target>();
  const waiting = new Set<string>(),
    withheld = new Set<string>();
  for (const { path, versions } of record.paths) {
    if (applied.has(path)) continue;
    const decided = versions.map(decisionOf);
    const rejected = decided.indexOf("rejected");
    const upTo = rejected < 0 ? versions.length : rejected;
    /** Whether a version from `from` on is somebody's accepted work, also when it is not theirs alone. */
    const holdsAccepted = (from: number): boolean =>
      versions.slice(from).some(({ by }) => by.some((id) => decisions.get(id) === "accepted"));
    if (holdsAccepted(upTo)) withheld.add(path);
    const before = decided.slice(0, upTo);
    if (before.includes("pending")) {
      if (holdsAccepted(0)) waiting.add(path);
    } else if (upTo > 0) ready.set(path, versions[upTo - 1]!.after);
  }
  const byPath = new Map(record.paths.map((item) => [item.path, item]));
  // A new file needs its new folder, whoever made that folder.
  for (const [path, target] of [...ready]) {
    if (target === null) continue;
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
      const parent = byPath.get(path.slice(0, at));
      const isNew =
        parent?.before === null &&
        parent.versions.some((version) => version.after?.kind === "directory");
      if (isNew && !applied.has(parent.path) && (ready.get(parent.path) ?? null) === null)
        ready.set(parent.path, { kind: "directory" });
    }
  }
  // A folder goes only together with everything that the run deleted or left in it.
  for (const [path, target] of [...ready]) {
    if (target !== null || byPath.get(path)?.before?.kind !== "directory") continue;
    const held = record.paths.filter(
      (other) =>
        other.path.startsWith(`${path}/`) &&
        !applied.has(other.path) &&
        ready.get(other.path) !== null,
    );
    if (held.length === 0) continue;
    ready.delete(path);
    const undecided = held.some((other) =>
      other.versions.some((version) => decisionOf(version) === "pending"),
    );
    (undecided ? waiting : withheld).add(path);
  }
  return { ready, waiting: [...waiting].sort(), withheld: [...withheld].sort() };
}

/**
 * Accepts and rejects results of a run, and applies to the workspace what the decisions allow. A decision is final: the
 * same one again changes no decision, and applies what an earlier call could not; the opposite one is refused.
 * Decisions of several processes take turns.
 *
 * The decision is stored before any file is written. A call that breaks off after that is finished by the same decision
 * again.
 *
 * @throws SocietyReviewError - When the run has no review, an id is unknown or decided otherwise, or the kept versions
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
      const view = await buildView(runDirectory, record, ready);
      try {
        const accepted: ReviewRecord = { ...record, entries };
        writeRecord(runDirectory, accepted);
        const merge = await applyView(resolvePath(location.workspaceRoot), record, view);
        const next: ReviewRecord = {
          ...accepted,
          applied: [...new Set([...record.applied, ...merge.applied])].sort(),
        };
        const done =
          !record.holdsMore &&
          entries.every((entry) => entry.decision === "accepted") &&
          next.applied.length === record.paths.length;
        if (done) await removeSocietyWorkDirectoryCopy({ path: runDirectory, given: new Map() });
        else
          try {
            writeRecord(runDirectory, next);
          } catch {
            // The decisions are stored and the files are there: the same decision again finds them applied.
          }
        return {
          review: publicReview(next),
          applied: merge.applied,
          waiting,
          withheld,
          notApplied: merge.notApplied,
          kept: !done,
        };
      } finally {
        await removeSocietyWorkDirectoryCopy({ path: view.root, given: new Map() });
      }
    },
    // Applying a large copy takes longer than a small file's update.
    { timeoutMs: 30_000, staleMs: 15 * 60_000 },
  );
}

/** A folder that holds the versions to apply and nothing else. */
interface View {
  readonly root: string;
  readonly ready: ReadonlyMap<string, Target>;
  readonly held: readonly SocietyWorkDirectoryMergeFailure[];
  readonly options: ResolvedSocietyMemberWorkDirectoryOptions;
}

/** @throws SocietyReviewError - `staged_copy_changed` when a version is not what the run left. */
async function buildView(
  runDirectory: string,
  record: ReviewRecord,
  wanted: ReadonlyMap<string, Target>,
): Promise<View> {
  const root = await mkdtemp(join(runDirectory, "apply-"));
  const options = resolveSocietyMemberWorkDirectoryOptions({
    parentDirectory: runDirectory,
    ...record.options,
  });
  const ready = new Map(wanted);
  const held: SocietyWorkDirectoryMergeFailure[] = [];
  try {
    for (const [path, target] of [...wanted].sort(([left], [right]) => (left < right ? -1 : 1))) {
      if (target === null) continue;
      const destination = join(root, path);
      await mkdir(target.kind === "directory" ? destination : dirname(destination), {
        recursive: true,
      });
      if (target.kind === "symlink") await symlink(target.target, destination);
      if (target.kind !== "file") continue;
      await copyVersion(runDirectory, path, target.sha256, destination);
      await chmod(destination, target.mode & 0o7777);
      if (await namesFolder(destination, runDirectory)) {
        ready.delete(path);
        held.push({
          path,
          reason: "it holds the path of the run's own folder, which is removed later",
        });
      }
    }
    const made = await snapshotSocietyWorkDirectory(root, options);
    for (const [path, target] of ready)
      if (!same(made.entries.get(path) ?? null, target)) throw new Error(path);
    return { root, ready, held, options };
  } catch {
    await removeSocietyWorkDirectoryCopy({ path: root, given: new Map() });
    throw new SocietyReviewError(
      "staged_copy_changed",
      `The files kept in ${runDirectory} changed after the run ended, so nothing was applied.`,
    );
  }
}

/** The kept version, or the staged file when it is the same one: the caller checks what it got. */
async function copyVersion(
  runDirectory: string,
  path: string,
  sha256: string,
  destination: string,
): Promise<void> {
  await copyFile(join(runDirectory, SOCIETY_REVIEW_VERSIONS, sha256), destination).catch(() =>
    copyFile(join(runDirectory, "root", path), destination),
  );
}

async function namesFolder(file: string, folder: string): Promise<boolean> {
  if ((await stat(file)).size > FOLDER_SCAN_MAX_BYTES) return false;
  return (await readFile(file)).includes(folder);
}

async function applyView(
  workspaceRoot: string,
  record: ReviewRecord,
  { root, ready, held, options }: View,
): Promise<{
  readonly applied: string[];
  readonly notApplied: SocietyWorkDirectoryMergeFailure[];
}> {
  if (ready.size === 0) return { applied: [], notApplied: [...held] };
  const befores = new Map(record.paths.map((item) => [item.path, item.before]));
  const made = await snapshotSocietyWorkDirectory(root, options);
  // The merge takes what differs from its base: the folders that only lead to a file are the same in both.
  const base = new Map(made.entries);
  const settled: string[] = [];
  for (const [path, target] of ready) {
    const before = befores.get(path) ?? null;
    if (same(before, target)) settled.push(path); // changed and changed back
    if (before === null) base.delete(path);
    else base.set(path, before);
  }
  for (const { path } of held) base.set(path, made.entries.get(path)!);
  const outcome = await mergeSocietyWorkDirectoryCopies({
    snapshot: { root: workspaceRoot, entries: base, skipped: made.skipped },
    copies: [
      {
        subtaskId: "review",
        memberId: "reviewer",
        copy: { path: root, given: new Map() },
        expected: made,
      },
    ],
    waveIndex: 0,
    options,
  });
  const result = outcome.merges[0];
  return {
    applied: [...(result?.merged ?? []).map((change) => change.path), ...settled].sort(),
    notApplied: [
      ...held,
      ...outcome.conflicts.map((conflict) => ({
        path: conflict.path,
        reason:
          conflict.underConflict === undefined
            ? "it changed in your workspace since the run started"
            : `it is under ${conflict.underConflict}, which changed in your workspace since the run started`,
      })),
      ...(result?.failed ?? []).filter((failure) => failure.neverMerged !== true),
      ...(result?.notMerged === undefined
        ? []
        : [...ready.keys()].map((path) => ({ path, reason: result.notMerged! }))),
    ],
  };
}
