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
 *   - a version that builds on a rejected one is never applied, also when it is the same file at another path;
 *   - a path waits while a version that would be applied is undecided;
 *   - a path whose versions do not explain what the run left is applied only when everybody who touched it is accepted;
 *   - a path that changed in the workspace since the run keeps what the workspace has.
 *
 * What is never applied, whatever is decided: a path whose name can stand for `.git` or `.omega`, and a symbolic link that
 * leads into one of them or out of the workspace, by itself or through other links. The other changes of the same member
 * are. The record is a file that anything on this computer can write, so this is checked at each decision, and nothing is
 * written through a link.
 *
 * @module society-review
 */
import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { writeFileAtomicSync } from "./atomic-json-file.js";
import { withFileLock } from "./file-lock.js";
import { regExpTest } from "./own-fields.js";
import { SOCIETY_REVIEW_VERSIONS, type SocietyReviewSteps } from "./society-review-recorder.js";
import type { SocietyRunResult } from "./society-runtime.js";
import type { NodeResult } from "./society-tree.js";
import {
  copySocietyWorkDirectoryFile,
  ensureRealParents,
  mergeSocietyWorkDirectoryCopies,
  removeSocietyWorkDirectoryCopy,
  resolveSocietyMemberWorkDirectoryOptions,
  sameSocietyWorkDirectoryEntry,
  snapshotSocietyWorkDirectory,
  type ResolvedSocietyMemberWorkDirectoryOptions,
  type SocietyWorkDirectoryChange,
  type SocietyWorkDirectoryMergeFailure,
  type SocietyWorkDirectorySnapshot,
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

/** One path that a result changed. */
export interface SocietyReviewChange extends SocietyWorkDirectoryChange {
  /** Where the symbolic link leads that the result left at the path. */
  readonly linkTarget?: string;
  /** Why this change is never applied, also when the result is accepted. */
  readonly refused?: string;
}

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
  readonly changes: readonly SocietyReviewChange[];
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
  /** Its bytes could not be kept. */
  readonly lost?: true;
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
 * another are one version each.
 *
 * A step that starts from something no step made shows that somebody else wrote the path before it, perhaps a member whose
 * record is missing. Its bytes may hold that work, so from there on the path has one version, the one the run left, and it
 * belongs to everybody who may have made it. The same holds for the whole path when its steps do not follow in order.
 */
function versionsOf(input: {
  readonly before: SocietyWorkDirectorySnapshotEntry | null;
  readonly left: SocietyWorkDirectorySnapshotEntry | null;
  readonly steps: SocietyReviewSteps["steps"];
  /** Results whose copy was merged with this path. */
  readonly merged: readonly string[];
  readonly unfinished: readonly string[];
  /** Who first made what the staged copy holds here, at any path. */
  readonly makers: readonly string[];
}): readonly PathVersion[] {
  const { before, left, steps, unfinished, makers } = input;
  const others = [...new Set([...unfinished, SOCIETY_REVIEW_SHARED_ENTRY, ...makers])];
  const explained = new Set(steps.flatMap((step) => step.by));
  const strays = input.merged.filter((id) => !explained.has(id));
  const known: (SocietyWorkDirectorySnapshotEntry | null)[] = [before];
  const gap = steps.findIndex((step) => {
    const starts = known.some((entry) => same(entry, step.before));
    known.push(step.after);
    return !starts;
  });
  const chain = chainOf(before, gap < 0 ? steps : steps.slice(0, gap));
  if (chain !== undefined && strays.length === 0) {
    if (gap >= 0) {
      if (chain.length === 0 && same(before, left)) return [];
      const by = steps.slice(gap).flatMap((step) => step.by);
      return [...chain, { by: [...new Set([...by, ...others])], after: left }];
    }
    if (same(chain.length === 0 ? before : chain.at(-1)!.after, left)) return chain;
    return [...chain, { by: others, after: left }];
  }
  if (same(before, left)) return [];
  const made = gap < 0 && steps.some((step) => same(step.after, left));
  return [
    { by: [...new Set([...explained, ...strays, ...(made ? unfinished : others)])], after: left },
  ];
}

/** One version for each step when every step follows from the one before it; else undefined. */
function chainOf(
  before: SocietyWorkDirectorySnapshotEntry | null,
  steps: SocietyReviewSteps["steps"],
): PathVersion[] | undefined {
  const versions: PathVersion[] = [];
  let earlier = before;
  let current = before;
  for (const step of steps) {
    const last = versions.at(-1);
    if (same(step.before, current)) {
      versions.push({ by: step.by, after: step.after });
      earlier = current;
      current = step.after;
    } else if (last !== undefined && same(step.before, earlier) && same(step.after, current)) {
      // Two members made the same change side by side.
      versions[versions.length - 1] = { ...last, by: [...new Set([...last.by, ...step.by])] };
    } else return undefined;
  }
  return versions;
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** What a file or link holds, to know it again at another path; undefined when that says nothing about who made it. */
function contentOf(
  entry: SocietyWorkDirectorySnapshotEntry | null | undefined,
): string | undefined {
  if (entry?.kind === "symlink") return `link ${entry.target}`;
  return entry?.kind === "file" && entry.sha256 !== EMPTY_SHA256 ? entry.sha256 : undefined;
}

/** The versions kept beside the staged copy, by the sha256 of their bytes. */
function keptVersions(runDirectory: string): ReadonlySet<string> {
  try {
    return new Set(readdirSync(join(runDirectory, SOCIETY_REVIEW_VERSIONS)));
  } catch {
    return new Set();
  }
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
  const atStart = new Set([...input.before.values()].map(contentOf));
  /** Who first made each content that the run did not start with. */
  const makers = new Map<string, readonly string[]>();
  /** By path, the contents that never reached the staged copy. */
  const leftOut = new Map<string, Set<string>>();
  for (const step of input.recorded.steps) {
    let by = named(step.by);
    // The copy of a stopped member, or one side of a conflict, never reached the staged copy. A later member may still
    // have taken its content from where it is saved, so its maker counts.
    const arrived =
      step.copy !== true || by.some((id) => merged.get(step.path)?.includes(id) === true);
    const earlier = steps.get(step.path) ?? [];
    const content = contentOf(step.after);
    // A file that a member moved or copied still belongs to whoever made it, also when that member's record is missing.
    if (content !== undefined && !atStart.has(content) && content !== contentOf(step.before)) {
      const first =
        makers.get(content) ??
        (step.found === true
          ? named([...input.recorded.unfinished, SOCIETY_REVIEW_SHARED_ENTRY])
          : []);
      // Members that made the same change to one path side by side all made it.
      const together =
        first.length === 0 ||
        contentOf(earlier.at(-1)?.after) === content ||
        (step.copy === true && leftOut.get(step.path)?.has(content) === true);
      makers.set(content, together ? [...new Set([...first, ...by])] : first);
      by = [...new Set([...by, ...first])];
      if (!arrived)
        leftOut.set(step.path, (leftOut.get(step.path) ?? new Set<string>()).add(content));
    }
    if (!arrived) continue;
    steps.set(step.path, [...earlier, { ...step, by }]);
  }
  const kept = keptVersions(input.runDirectory);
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
        makers: makers.get(contentOf(left) ?? "") ?? [],
      }).map((version) =>
        version.after?.kind !== "file" ||
        kept.has(version.after.sha256) ||
        same(version.after, left)
          ? version
          : { ...version, lost: true as const },
      );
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

function publicReview({ runId, createdAt, entries, applied, paths }: ReviewRecord): SocietyReview {
  const byPath = new Map(paths.map((item) => [item.path, item]));
  const shown = (id: string, { path, change }: SocietyReviewChange): SocietyReviewChange => {
    const item = byPath.get(path);
    const version = item?.versions.filter(({ by }) => by.includes(id)).at(-1);
    if (item === undefined || version === undefined) return { path, change };
    const refused = refusalOf(item, version);
    return {
      path,
      change,
      ...(version.after?.kind === "symlink" ? { linkTarget: version.after.target } : {}),
      ...(refused === undefined ? {} : { refused }),
    };
  };
  return {
    runId,
    createdAt,
    entries: entries.map((entry) => ({
      ...entry,
      changes: entry.changes.map((change) => shown(entry.id, change)),
    })),
    applied,
  };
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

/**
 * Whether a file system may take `name` for `.git`, in which git runs what it finds, or `.omega`, which Omega trusts: in
 * other letter case, with characters it leaves out, or by the short name that Windows gives it (`GIT~1`, `GI1A2B~1`).
 */
function isClosedName(name: string): boolean {
  // On Windows a stream follows a colon, and dots and spaces at the end do not count.
  let plain = name
    .replace(/\p{Cf}/gu, "")
    .toLowerCase()
    .split(":")[0]!;
  while (plain.endsWith(".") || plain.endsWith(" ")) plain = plain.slice(0, -1);
  return regExpTest(/^(?:\.git|\.omega|(?:git|omega|(?:gi|om)[0-9a-f]{4})~[0-9]+)$/u, plain);
}

/** A path that stays below the folder it is relative to: the record is a file that anything on this computer can write. */
function isInside(path: unknown): path is string {
  return (
    typeof path === "string" &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/**
 * Whether a symbolic link at `path` leads to something in the workspace that is not closed. A `..` counts only at the
 * start of the target: after a name, that name may be a link itself, and `..` then leads elsewhere than it reads.
 */
function linkStaysInside(path: string, target: string): boolean {
  if (target === "" || target.startsWith("/") || regExpTest(/[\\\0]|^[a-z]:/iu, target))
    return false;
  let above = path.split("/").length - 1;
  let named = false;
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (named || above === 0) return false;
      above -= 1;
    } else if (isClosedName(part)) return false;
    else named = true;
  }
  return true;
}

/** How many links a path may lead through, as on Linux. */
const LINK_HOPS = 40;
/** How many turns the search below takes at most, whatever a record holds. */
const LINK_TURNS = 1_000;

/** The accepted versions, by a form of their path that is the same for names a file system may take for one. */
type Planned = ReadonlyMap<string, readonly { readonly path: string; readonly target: Target }[]>;
const foldedPath = (path: string): string => path.normalize("NFC").toLowerCase();

function plannedOf(accepted: ReadonlyMap<string, Target>): Planned {
  const planned = new Map<string, { readonly path: string; readonly target: Target }[]>();
  for (const [path, target] of accepted) {
    const key = foldedPath(path);
    planned.set(key, [...(planned.get(key) ?? []), { path, target }]);
  }
  return planned;
}

/**
 * Follows a symbolic link at `path` through every link after it, name by name. The merge may still hold back any planned
 * version, so where one is planned, both it and what the workspace has now are followed.
 *
 * @returns undefined when every way stays in the workspace, away from `.git` and `.omega`. Otherwise, or when that cannot
 * be told (a circle, too many links, a folder that cannot be read), the planned links on the way that does not.
 */
function strayWay(
  workspaceRoot: string,
  planned: Planned,
  path: string,
  target: string,
): readonly string[] | undefined {
  const roots = [workspaceRoot, realpathSync(workspaceRoot)];
  /** The turns taken; true while one is being followed, so that meeting it again is a circle. */
  const turns = new Map<string, boolean>();

  const follow = (
    folder: readonly string[],
    to: string,
    rest: readonly string[],
    passed: readonly string[],
    hops: number,
  ): readonly string[] | undefined => {
    let from = folder;
    let way = to;
    if (way.startsWith("/")) {
      const root = roots.find((item) => way === item || way.startsWith(`${item}/`));
      if (root === undefined) return passed;
      from = [];
      way = way.slice(root.length);
    }
    if (to === "" || hops > LINK_HOPS || regExpTest(/[\\\0]|^[a-z]:/iu, way)) return passed;
    const parts = [...way.split("/"), ...rest].filter((part) => part !== "" && part !== ".");
    const turn = `${from.join("/")}\0${parts.join("/")}`;
    const taken = turns.get(turn);
    if (taken !== undefined) return taken ? passed : undefined;
    if (turns.size >= LINK_TURNS) return passed;
    turns.set(turn, true);
    const stray = walk(from, parts, passed, hops);
    turns.set(turn, false);
    return stray;
  };

  const walk = (
    from: readonly string[],
    parts: readonly string[],
    passed: readonly string[],
    hops: number,
  ): readonly string[] | undefined => {
    let folder = from;
    /** Whether the way so far is made of folders that are there. */
    let real = true;
    for (const [index, part] of parts.entries()) {
      if (part === "..") {
        if (!real || folder.length === 0) return passed;
        folder = folder.slice(0, -1);
        continue;
      }
      if (isClosedName(part)) return passed;
      const at = [...folder, part].join("/");
      const rest = parts.slice(index + 1);
      let plans = planned.get(foldedPath(at)) ?? [];
      let isLink: boolean, isFolder: boolean;
      try {
        const there = lstatSync(join(workspaceRoot, at), { throwIfNoEntry: false });
        // A name in other letter case is another file when both are there, or when this one is planned by itself.
        if (there !== undefined || plans.some((plan) => plan.path === at))
          plans = plans.filter((plan) => {
            if (plan.path === at) return true;
            const other = lstatSync(join(workspaceRoot, plan.path), { throwIfNoEntry: false });
            return there !== undefined && other?.ino === there.ino && other.dev === there.dev;
          });
        for (const plan of plans) {
          if (plan.target?.kind !== "symlink") continue;
          const stray = follow(folder, plan.target.target, rest, [...passed, plan.path], hops + 1);
          if (stray !== undefined) return stray;
        }
        isLink = there?.isSymbolicLink() === true;
        isFolder = there?.isDirectory() === true;
        if (isLink) {
          const next = readlinkSync(join(workspaceRoot, at));
          const stray = follow(folder, next, rest, passed, hops + 1);
          if (stray !== undefined) return stray;
        }
      } catch {
        return passed;
      }
      // Past a link, only a folder that is planned in its place leads on.
      if (isLink && !plans.some(({ target }) => target?.kind === "directory")) return undefined;
      real &&= isFolder;
      folder = [...folder, part];
    }
    return undefined;
  };

  return follow(path.split("/").slice(0, -1), target, [], [], 1);
}

/** Where the symbolic link at `path` leads; undefined when there is none. */
function linkAt(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The links of `ready` that may not be made, although each reads well by itself: one that leads out of the workspace, or
 * to a closed name, through other links, and one through which a link of an earlier decision would.
 */
function strayLinks(
  workspaceRoot: string,
  record: ReviewRecord,
  ready: ReadonlyMap<string, Target>,
  /** `ready`, and the accepted versions that are refused by themselves: a link to one of these is not made either. */
  accepted: ReadonlyMap<string, Target>,
): ReadonlySet<string> {
  const planned = plannedOf(accepted);
  const stray = new Set<string>();
  const befores = new Map(record.paths.map(({ path, before }) => [path, before]));
  for (const [path, target] of ready)
    if (
      target?.kind === "symlink" &&
      !same(befores.get(path) ?? null, target) &&
      strayWay(workspaceRoot, planned, path, target.target) !== undefined
    )
      stray.add(path);
  for (const path of record.applied) {
    const target = isInside(path) ? linkAt(join(workspaceRoot, path)) : undefined;
    if (target === undefined) continue;
    for (const passed of strayWay(workspaceRoot, planned, path, target) ?? [])
      if (ready.has(passed)) stray.add(passed);
  }
  return stray;
}

/** Why a version is never applied, whoever is accepted; undefined when it may be. */
function refusalOf(
  { path, before }: Pick<ReviewedPath, "path" | "before">,
  { after, lost }: PathVersion,
): string | undefined {
  if (path.includes("\\")) return "its name has a backslash, which some systems take for a folder";
  if (path.split("/").some(isClosedName))
    return "some systems take its name for .git or .omega, which a review never changes";
  if (after?.kind === "symlink" && !same(before, after) && !linkStaysInside(path, after.target))
    return "it is a symbolic link that leads out of the workspace, or to .git or .omega";
  if (lost === true) return "this version could not be kept when the member finished";
  return undefined;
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
  /** Accepted changes that are never applied, with why. */
  readonly refused: readonly SocietyWorkDirectoryMergeFailure[];
}

/** The folders above a path, the nearest first. */
function foldersAbove(path: string): string[] {
  const folders: string[] = [];
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1))
    folders.push(path.slice(0, at));
  return folders;
}

/** Sorts the paths that are not applied yet by what the decisions say about their versions. */
function sortPaths(
  record: ReviewRecord,
  entries: readonly SocietyReviewEntry[],
  workspaceRoot: string,
): SortedPaths {
  const decisions = new Map(entries.map((entry) => [entry.id, entry.decision]));
  const decisionOf = ({ by }: PathVersion): SocietyReviewDecision => {
    const all = by.map((id) => decisions.get(id) ?? "pending");
    return all.includes("rejected") ? "rejected" : all.includes("pending") ? "pending" : "accepted";
  };
  const applied = new Set(record.applied);
  const ready = new Map<string, Target>(),
    accepted = new Map<string, Target>();
  const waiting = new Set<string>(),
    withheld = new Set<string>(),
    refused = new Map<string, string>();
  for (const item of record.paths) {
    const { path, versions } = item;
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
    } else if (upTo > 0) {
      const version = versions[upTo - 1]!;
      accepted.set(path, version.after);
      const reason = refusalOf(item, version);
      if (reason === undefined) ready.set(path, version.after);
      else refused.set(path, reason);
    }
  }
  for (const path of strayLinks(workspaceRoot, record, ready, accepted)) {
    ready.delete(path);
    refused.set(
      path,
      "it is a symbolic link that leads out of the workspace, to .git or .omega, or in a circle, together with other links",
    );
  }
  const byPath = new Map(record.paths.map((item) => [item.path, item]));
  const folders = new Set(record.paths.flatMap(({ path }) => foldersAbove(path)));
  const below = (folder: string): ReviewedPath[] =>
    record.paths.filter(({ path }) => path.startsWith(`${folder}/`));
  // A folder goes, or gives its place to a file or a link, only together with everything the run deleted or left in it.
  for (const [path, target] of [...ready]) {
    if (!folders.has(path) || target?.kind === "directory") continue;
    if (target === null && byPath.get(path)?.before?.kind !== "directory") continue;
    const held = below(path).filter(
      (other) => !applied.has(other.path) && ready.get(other.path) !== null,
    );
    if (held.length === 0) continue;
    ready.delete(path);
    const undecided = held.some((other) =>
      other.versions.some((version) => decisionOf(version) === "pending"),
    );
    if (held.some((other) => refused.has(other.path)))
      refused.set(path, "something in this folder is not applied");
    else (undecided ? waiting : withheld).add(path);
  }
  // A file or link that is not applied does not replace a folder, so what its member deleted to make room for it stays.
  for (const { path, versions } of record.paths) {
    if (!folders.has(path)) continue;
    const at = versions
      .map(({ after }) => after !== null && after.kind !== "directory")
      .lastIndexOf(true);
    if (at < 0) continue;
    const decided = versions.slice(0, at + 1).map(decisionOf);
    if (
      (ready.has(path) || applied.has(path)) &&
      decided.every((decision) => decision === "accepted")
    )
      continue;
    for (const other of below(path)) {
      const madeRoom = other.versions.some(
        ({ by, after }) => after === null && by.some((id) => versions[at]!.by.includes(id)),
      );
      if (ready.get(other.path) !== null || !madeRoom) continue;
      ready.delete(other.path);
      if (refused.has(path))
        refused.set(other.path, "it is in a folder whose replacement is not applied");
      else
        (waiting.has(path) && !decided.includes("rejected") ? waiting : withheld).add(other.path);
    }
  }
  // A new file needs its new folder, whoever made that folder.
  for (const [path, target] of [...ready]) {
    if (target === null) continue;
    for (const folder of foldersAbove(path)) {
      const parent = byPath.get(folder);
      const isNew =
        parent?.before === null &&
        parent.versions.some((version) => version.after?.kind === "directory");
      if (isNew && !applied.has(parent.path) && (ready.get(parent.path) ?? null) === null)
        ready.set(parent.path, { kind: "directory" });
    }
  }
  return {
    ready,
    waiting: [...waiting].sort(),
    withheld: [...withheld].sort(),
    refused: [...refused].map(([path, reason]) => ({ path, reason })),
  };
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
      const workspaceRoot = resolvePath(location.workspaceRoot);
      const { ready, waiting, withheld, refused } = sortPaths(record, entries, workspaceRoot);
      const view = await buildView(runDirectory, record, ready);
      try {
        const accepted: ReviewRecord = { ...record, entries };
        writeRecord(runDirectory, accepted);
        const merge = await applyView(workspaceRoot, record, view);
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
          notApplied: [...refused, ...merge.notApplied],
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
  /** What the folder was checked to hold: it is applied only while it still does. */
  readonly made: SocietyWorkDirectorySnapshot;
}

/** A kept version does not hold what the record says. */
class ChangedVersionError extends Error {}

/**
 * Makes the folder that is applied. Folders and files come first and links last, and each goes only below real folders, so
 * nothing is written through a link, also where a file system takes two different names for one.
 *
 * @throws SocietyReviewError - `staged_copy_changed` when a version is not what the run left.
 */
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
  const hold = (path: string, reason: string): void => {
    ready.delete(path);
    held.push({ path, reason });
  };
  const inOrder = [...wanted].sort(([left], [right]) => (left < right ? -1 : 1));
  try {
    for (const [path, target] of inOrder) {
      if (target === null || target.kind === "symlink") continue;
      const isFolder = target.kind === "directory";
      await ensureRealParents(root, isFolder ? `${path}/.` : path, true);
      if (target.kind !== "file") continue;
      const destination = join(root, path);
      await copyVersion(runDirectory, path, target.sha256, destination);
      await chmod(destination, target.mode & 0o777);
      if (await namesFolder(destination, runDirectory)) {
        await rm(destination);
        hold(path, "it holds the path of the run's own folder, which is removed later");
      }
    }
    for (const [path, target] of inOrder) {
      if (target?.kind !== "symlink") continue;
      await ensureRealParents(root, path, true);
      await symlink(target.target, join(root, path));
    }
    const made = await snapshotSocietyWorkDirectory(root, options);
    for (const [path, target] of ready)
      if (!same(made.entries.get(path) ?? null, target)) throw new ChangedVersionError(path);
    for (const [path, entry] of made.entries)
      if (entry.kind !== "directory" && !same(ready.get(path) ?? null, entry))
        throw new ChangedVersionError(path);
    return { root, ready, held, options, made };
  } catch (error) {
    await removeSocietyWorkDirectoryCopy({ path: root, given: new Map() });
    throw new SocietyReviewError(
      "staged_copy_changed",
      error instanceof ChangedVersionError
        ? `The files kept in ${runDirectory} changed after the run ended, so nothing was applied.`
        : `The accepted files could not be put together in ${runDirectory}, so nothing was applied: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Copies the kept version, or the staged file when it is the same one. */
async function copyVersion(
  runDirectory: string,
  path: string,
  sha256: string,
  destination: string,
): Promise<void> {
  for (const [root, relative] of [
    [join(runDirectory, SOCIETY_REVIEW_VERSIONS), sha256],
    [join(runDirectory, "root"), path],
  ] as const) {
    if ((await copySocietyWorkDirectoryFile(root, relative, destination))?.sha256 === sha256)
      return;
    await rm(destination, { force: true });
  }
  throw new ChangedVersionError(path);
}

async function namesFolder(file: string, folder: string): Promise<boolean> {
  if ((await stat(file)).size > FOLDER_SCAN_MAX_BYTES) return false;
  return (await readFile(file)).includes(folder);
}

async function applyView(
  workspaceRoot: string,
  record: ReviewRecord,
  { root, ready, held, options, made }: View,
): Promise<{
  readonly applied: string[];
  readonly notApplied: SocietyWorkDirectoryMergeFailure[];
}> {
  if (ready.size === 0) return { applied: [], notApplied: [...held] };
  const befores = new Map(record.paths.map((item) => [item.path, item.before]));
  // The merge takes what differs from its base: the folders that only lead to a file are the same in both.
  const base = new Map(made.entries);
  const settled: string[] = [];
  for (const [path, target] of ready) {
    const before = befores.get(path) ?? null;
    if (same(before, target)) settled.push(path); // changed and changed back
    if (before === null) base.delete(path);
    else base.set(path, before);
  }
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
