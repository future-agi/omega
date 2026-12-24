/**
 * What the members of a society run with a `workDirectory` changed that is not in it, kept beside the run's queue file
 * so that a `resume` can still name it.
 *
 * A resumed run does not run a completed subtask again: it reuses the subtask's artifact. The files that subtask
 * changed are in the work directory from the run before, except those its merge left out or held back in a conflict.
 * The queue file does not know about them, because a subtask settles before its wave is merged. This record does: it is
 * written when a subtask starts in its copy (a run that ends before the merge loses every copy), when a subtask is
 * reused, after each merge, and at the end of the run, to `<queueFilePath>.unmerged.json`. It is removed when nothing is
 * missing.
 *
 * A record that cannot be read counts as missing work of each reused subtask, and it is left as it is, so a later
 * resume says so too. A record that cannot be written is an error of the run's durable receipt. A resume without a
 * record says nothing: none is there when nothing was missing, when it could not be written, and when an older version
 * wrote the queue file.
 *
 * @module society-left-out-record
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  readLeftOutVersion,
  setLeftOutVersion,
  societyMergeLeftWorkOut,
  type SocietyWorkDirectoryConflict,
  type SocietyWorkDirectoryMerge,
  type SocietyWorkDirectoryMergeFailure,
  type SocietyWorkDirectorySnapshotEntry,
} from "./society-work-directory.js";
import { ownField } from "./own-fields.js";

/** The end of the record's name, after the queue file's. */
export const SOCIETY_LEFT_OUT_RECORD_SUFFIX = ".unmerged.json";
const RUN_ENDED =
  "the run ended before it recorded the merge of this copy, so changes of it may be missing";
const UNREADABLE =
  "the record of what this part's copy left out could not be read, so changes of it may be missing";

/** A failure with the version it left out: absent when that is not known, null when the member deleted the path. */
type RecordedFailure = SocietyWorkDirectoryMergeFailure & {
  readonly version?: SocietyWorkDirectorySnapshotEntry | null;
};
type RecordedMerge = Omit<SocietyWorkDirectoryMerge, "failed"> & {
  readonly failed?: readonly RecordedFailure[];
};
interface LeftOut {
  readonly merges: readonly RecordedMerge[];
  readonly conflicts: readonly SocietyWorkDirectoryConflict[];
}

/** One run's record. Every method is a no-op for a run without a queue file or a work directory. */
export interface SocietyLeftOutRecord {
  /** This subtask runs in this run, so what it left out in the run before no longer counts. Until `merged`, all of its work is only in its copy, when it has one. */
  readonly started: (subtaskId: string) => void;
  /** Copies were made for these subtasks. Each counts once its subtask starts; a reused one has no work in it. */
  readonly copied: (
    waveIndex: number,
    parts: readonly { readonly subtaskId: string; readonly memberId: string }[],
  ) => void;
  /** A wave ended: `merges` and `conflicts` are the run's so far. */
  readonly merged: (
    merges: readonly SocietyWorkDirectoryMerge[],
    conflicts: readonly SocietyWorkDirectoryConflict[],
  ) => void;
  /** What a subtask the run reuses left out in the run before; each conflict is given once. */
  readonly reused: (
    subtaskId: string,
    memberId: string,
  ) => {
    readonly merges: readonly SocietyWorkDirectoryMerge[];
    readonly conflicts: readonly SocietyWorkDirectoryConflict[];
  };
}

export function openSocietyLeftOutRecord(input: {
  readonly queueFilePath: string | undefined;
  readonly workDirectory: string | undefined;
  readonly resume: boolean;
  readonly onError: (message: string) => void;
}): SocietyLeftOutRecord {
  const { queueFilePath, workDirectory } = input;
  const nothing = { merges: [], conflicts: [] };
  if (queueFilePath === undefined || workDirectory === undefined)
    return {
      started: () => undefined,
      copied: () => undefined,
      merged: () => undefined,
      reused: () => nothing,
    };
  const file = `${queueFilePath}${SOCIETY_LEFT_OUT_RECORD_SUFFIX}`;
  const before = input.resume ? readRecord(file) : nothing;
  if (before === undefined) input.onError(`left-out record: ${file} could not be read`);
  // What the run before left out stays in the record until its subtask is reused or runs again here.
  let earlier: LeftOut = before ?? nothing;
  let now: LeftOut = nothing;
  let made: readonly RecordedMerge[] = [];
  let copies: readonly RecordedMerge[] = [];
  const again = new Set<string>();
  const write = (): void => {
    if (before === undefined) return;
    const left: LeftOut = {
      merges: [...earlier.merges, ...now.merges, ...copies],
      conflicts: [...earlier.conflicts, ...now.conflicts],
    };
    try {
      writeRecord(file, left);
    } catch (error) {
      input.onError(`left-out record: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return {
    started: (subtaskId) => {
      again.add(subtaskId);
      earlier = {
        merges: earlier.merges.filter((merge) => merge.subtaskId !== subtaskId),
        conflicts: earlier.conflicts.filter(
          (conflict) => !conflict.members.every((member) => again.has(member.subtaskId)),
        ),
      };
      copies = [
        ...copies.filter((copy) => copy.subtaskId !== subtaskId),
        ...made.filter((copy) => copy.subtaskId === subtaskId),
      ];
      write();
    },
    copied: (waveIndex, parts) => {
      copies = [];
      made = parts.map((part) => ({
        waveIndex,
        ...part,
        merged: [],
        conflicted: [],
        notMerged: RUN_ENDED,
      }));
    },
    merged: (merges, conflicts) => {
      made = [];
      copies = [];
      now = { merges: merges.filter(societyMergeLeftWorkOut).map(recorded), conflicts };
      write();
    },
    reused: (subtaskId, memberId) => {
      if (before === undefined)
        return {
          merges: [
            {
              waveIndex: 0,
              subtaskId,
              memberId,
              merged: [],
              conflicted: [],
              notMerged: UNREADABLE,
            },
          ],
          conflicts: [],
        };
      const mine = earlier;
      const isOf = (conflict: SocietyWorkDirectoryConflict): boolean =>
        conflict.members.some((member) => member.subtaskId === subtaskId);
      earlier = {
        merges: mine.merges.filter((merge) => merge.subtaskId !== subtaskId),
        conflicts: mine.conflicts.filter((conflict) => !isOf(conflict)),
      };
      const left: LeftOut = {
        merges: mine.merges.filter((merge) => merge.subtaskId === subtaskId),
        conflicts: mine.conflicts.filter(isOf),
      };
      now = {
        merges: [...now.merges, ...left.merges],
        conflicts: [...now.conflicts, ...left.conflicts],
      };
      write();
      return { merges: left.merges.map(restored), conflicts: left.conflicts };
    },
  };
}

function recorded(merge: SocietyWorkDirectoryMerge): RecordedMerge {
  return merge.failed === undefined
    ? merge
    : {
        ...merge,
        failed: merge.failed.map((failure) => {
          const version = readLeftOutVersion(failure);
          return version === undefined ? failure : { ...failure, version: version.entry ?? null };
        }),
      };
}

function restored(merge: RecordedMerge): SocietyWorkDirectoryMerge {
  return merge.failed === undefined
    ? merge
    : {
        ...merge,
        failed: merge.failed.map(({ version, ...failure }) =>
          version === undefined ? failure : setLeftOutVersion(failure, version ?? undefined),
        ),
      };
}

function writeRecord(file: string, left: LeftOut): void {
  if (left.merges.length === 0 && left.conflicts.length === 0) {
    removeIfThere(file);
    return;
  }
  // A new file renamed into place: a run that dies while it writes leaves the record it had, and no link is followed.
  const temporary = `${file}.tmp`;
  removeIfThere(temporary);
  writeFileSync(temporary, `${JSON.stringify({ version: 1, ...left })}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temporary, file);
}

function removeIfThere(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** The record in `file`: empty when there is none, undefined when it is not one this module wrote. */
function readRecord(file: string): LeftOut | undefined {
  try {
    lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { merges: [], conflicts: [] }
      : undefined;
  }
  let handle: number | undefined;
  try {
    handle = openSync(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    if (!fstatSync(handle).isFile()) return undefined;
    const value: unknown = JSON.parse(readFileSync(handle, "utf8"));
    const merges = listOf(value, "merges"),
      conflicts = listOf(value, "conflicts");
    if (
      ownField(value, "version") !== 1 ||
      merges === undefined ||
      conflicts === undefined ||
      !merges.every(isMerge) ||
      !conflicts.every(isConflict)
    )
      return undefined;
    return { merges, conflicts };
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

function listOf(value: unknown, key: string): readonly unknown[] | undefined {
  const list: unknown =
    value !== null && typeof value === "object" ? ownField(value, key) : undefined;
  return Array.isArray(list) ? list : undefined;
}
const hasText = (value: unknown, ...keys: readonly string[]): value is object =>
  value !== null &&
  typeof value === "object" &&
  keys.every((key) => typeof ownField(value, key) === "string");
const isFailure = (value: unknown): value is RecordedFailure => {
  if (!hasText(value, "path", "reason")) return false;
  const version: unknown = ownField(value, "version");
  return version === undefined || version === null || hasText(version, "kind");
};
const isMerge = (value: unknown): value is RecordedMerge =>
  hasText(value, "subtaskId", "memberId") &&
  typeof ownField(value, "waveIndex") === "number" &&
  listOf(value, "merged") !== undefined &&
  listOf(value, "conflicted") !== undefined &&
  (ownField(value, "failed") === undefined || listOf(value, "failed")?.every(isFailure) === true);
const isConflict = (value: unknown): value is SocietyWorkDirectoryConflict =>
  hasText(value, "path") &&
  typeof ownField(value, "waveIndex") === "number" &&
  listOf(value, "members")?.every((member) =>
    hasText(member, "memberId", "subtaskId", "change"),
  ) === true;
