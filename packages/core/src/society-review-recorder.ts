/**
 * Records which version of which file each member of a society made, so that its result can be accepted or rejected on
 * its own afterwards ({@link writeSocietyReview}).
 *
 * A member that works beside others has a copy of the work directory. One that works alone, such as a part that builds on
 * two others, writes into the work directory itself, over what they made. For both, the folder is read before and after
 * the member works, and each version is kept under its hash: without it, rejecting the later member could not bring back
 * the earlier one's file.
 *
 * Files may change while they are recorded, such as the log of a server that a member left. A version is what its copy
 * holds, so a file that changes does not stop the record of the others.
 *
 * Recording never fails a run. A member whose folder could not be read is named as `unfinished`, and the review then
 * holds back the files that nobody's versions explain until that member is accepted too.
 *
 * @module society-review-recorder
 */
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  copySocietyWorkDirectoryFile,
  readSocietyWorkDirectoryPath,
  sameSocietyWorkDirectoryEntry,
  snapshotSocietyWorkDirectory,
  type ResolvedSocietyMemberWorkDirectoryOptions,
  type SocietyWorkDirectorySnapshot,
  type SocietyWorkDirectorySnapshotEntry,
} from "./society-work-directory.js";

/** The folder of a run that keeps the versions, by the sha256 of their bytes. */
export const SOCIETY_REVIEW_VERSIONS = "versions";

/** How often a folder, or a path that changes its kind, is read before it counts as one that cannot be. */
const READINGS = 3;
/** How many versions are copied at once. */
const COPIES_AT_ONCE = 8;

const contentKey = (entry: SocietyWorkDirectorySnapshotEntry): string =>
  entry.kind === "file" ? entry.sha256 : entry.kind === "symlink" ? `link ${entry.target}` : "";

/** One member's change to one path. */
export interface SocietyReviewStep {
  /** The results it belongs to: one, or all that wrote into the same folder at the same time. */
  readonly by: readonly string[];
  /** The path, relative to the work directory, with `/` between its parts. */
  readonly path: string;
  /** What the member found there; null when there was nothing. */
  readonly before: SocietyWorkDirectorySnapshotEntry | null;
  /** What it left there; null when it deleted the path. */
  readonly after: SocietyWorkDirectorySnapshotEntry | null;
  /** The folder already held a file or link with this content, perhaps at another path, when the member started. */
  readonly found?: true;
  /** The member worked in its own copy, so the change counts only when the copy was merged. */
  readonly copy?: true;
}

/** What a run's members did, in the order they finished. */
export interface SocietyReviewSteps {
  readonly steps: readonly SocietyReviewStep[];
  /** Results of members that still worked when the run ended, or whose folder could not be read. */
  readonly unfinished: readonly string[];
}

/** Records the members of one run. */
export interface SocietyReviewRecorder {
  /** Runs one member's work and records what it changes in `directory`. The answer or error is the member's own. */
  member<T>(
    input: {
      /** The id of the member's result in the review. */
      readonly id: string;
      readonly directory: string;
      /** Whether `directory` is the member's own copy. */
      readonly copy: boolean;
    },
    work: () => Promise<T>,
  ): Promise<T>;
  /** What was recorded, once every version that is being kept is stored. */
  finish(): Promise<SocietyReviewSteps>;
}

/**
 * Makes the recorder of one run. Hand every member's work to it, and its answer to `writeSocietyReview`.
 *
 * @param input - `runDirectory`: the run's folder. `options`: how its folders are read, as for its copies.
 */
export function createSocietyReviewRecorder(input: {
  readonly runDirectory: string;
  readonly options: ResolvedSocietyMemberWorkDirectoryOptions;
}): SocietyReviewRecorder {
  const versions = join(input.runDirectory, SOCIETY_REVIEW_VERSIONS);
  const steps: SocietyReviewStep[] = [];
  const unknown = new Set<string>();
  const recording = new Set<Promise<void>>();
  /** The members at work in a shared folder now, each with everybody who worked there at the same time. */
  const working = new Map<
    string,
    Map<object, { readonly id: string; readonly beside: Set<string> }>
  >();

  const read = async (directory: string): Promise<SocietyWorkDirectorySnapshot | undefined> => {
    for (let reading = 1; reading <= READINGS; reading++) {
      const snapshot = await snapshotSocietyWorkDirectory(directory, input.options).catch(
        () => undefined,
      );
      if (snapshot !== undefined) return snapshot;
    }
    return undefined;
  };

  /**
   * Keeps what a path holds, and answers with exactly that: a file that is written meanwhile is not what `seen` says any
   * more. A version that cannot be kept is answered as it was seen; the review then never applies it.
   */
  const keep = async (
    directory: string,
    path: string,
    seen: SocietyWorkDirectorySnapshotEntry | undefined,
  ): Promise<SocietyWorkDirectorySnapshotEntry | undefined> => {
    let now = seen;
    try {
      await mkdir(versions, { recursive: true });
      for (let reading = 1; now?.kind === "file" && reading <= READINGS; reading++) {
        const part = join(versions, `.${randomUUID()}`);
        try {
          const kept = await copySocietyWorkDirectoryFile(directory, path, part);
          if (kept !== undefined) {
            await rename(part, join(versions, kept.sha256));
            return kept;
          }
        } finally {
          await rm(part, { force: true });
        }
        now = await readSocietyWorkDirectoryPath(directory, path);
      }
      return now;
    } catch {
      return seen;
    }
  };

  const record = async (
    directory: string,
    before: SocietyWorkDirectorySnapshot | undefined,
    by: readonly string[],
    copy: boolean,
  ): Promise<void> => {
    const after = await read(directory);
    if (before === undefined || after === undefined) {
      for (const id of by) unknown.add(id);
      return;
    }
    const changed = [...new Set([...before.entries.keys(), ...after.entries.keys()])].filter(
      (path) => !sameSocietyWorkDirectoryEntry(before.entries.get(path), after.entries.get(path)),
    );
    const held = new Set([...before.entries.values()].map(contentKey));
    for (let at = 0; at < changed.length; at += COPIES_AT_ONCE) {
      const paths = changed.slice(at, at + COPIES_AT_ONCE);
      const kept = await Promise.all(
        paths.map((path) => keep(directory, path, after.entries.get(path))),
      );
      for (const [index, path] of paths.entries()) {
        const was = before.entries.get(path);
        const is = kept[index];
        if (sameSocietyWorkDirectoryEntry(was, is)) continue; // changed back meanwhile
        const found = is !== undefined && is.kind !== "directory" && held.has(contentKey(is));
        steps.push({
          by,
          path,
          before: was ?? null,
          after: is ?? null,
          ...(found ? { found } : {}),
          ...(copy ? { copy } : {}),
        });
      }
    }
  };

  return {
    async member({ id, directory, copy }, work) {
      const token = {};
      const here = { id, beside: new Set([id]) };
      const others = working.get(directory) ?? new Map();
      if (!copy) {
        for (const other of others.values()) {
          other.beside.add(id);
          here.beside.add(other.id);
        }
        working.set(directory, others.set(token, here));
      }
      const before = await read(directory);
      try {
        return await work();
      } finally {
        const done = record(directory, before, [...here.beside], copy);
        recording.add(done);
        await done;
        recording.delete(done);
        others.delete(token);
      }
    },
    async finish() {
      await Promise.all(recording);
      const atWork = [...working.values()].flatMap((folder) =>
        [...folder.values()].map((member) => member.id),
      );
      return { steps: [...steps], unfinished: [...new Set([...atWork, ...unknown])] };
    },
  };
}
