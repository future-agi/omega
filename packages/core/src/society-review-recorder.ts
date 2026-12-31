/**
 * Records which version of which file each member of a society made, so that its result can be accepted or rejected on
 * its own afterwards ({@link writeSocietyReview}).
 *
 * A member that works beside others has a copy of the work directory. One that works alone, such as a part that builds on
 * two others, writes into the work directory itself, over what they made. For both, the folder is read before and after
 * the member works, and each version is kept under its hash: without it, rejecting the later member could not bring back
 * the earlier one's file.
 *
 * Recording never fails a run. A member whose versions could not be kept is named as `unfinished`, and the review then
 * holds back the files that nobody's versions explain until that member is accepted too.
 *
 * @module society-review-recorder
 */
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  sameSocietyWorkDirectoryEntry,
  snapshotSocietyWorkDirectory,
  type ResolvedSocietyMemberWorkDirectoryOptions,
  type SocietyWorkDirectorySnapshot,
  type SocietyWorkDirectorySnapshotEntry,
} from "./society-work-directory.js";

/** The folder of a run that keeps the versions, by the sha256 of their bytes. */
export const SOCIETY_REVIEW_VERSIONS = "versions";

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
  /** The member worked in its own copy, so the change counts only when the copy was merged. */
  readonly copy?: true;
}

/** What a run's members did, in the order they finished. */
export interface SocietyReviewSteps {
  readonly steps: readonly SocietyReviewStep[];
  /** Results of members that still worked when the run ended, or whose versions could not be kept. */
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

  const read = (directory: string): Promise<SocietyWorkDirectorySnapshot | undefined> =>
    snapshotSocietyWorkDirectory(directory, input.options).catch(() => undefined);

  const keep = async (directory: string, path: string, sha256: string): Promise<void> => {
    await mkdir(versions, { recursive: true });
    const part = join(versions, `.${randomUUID()}`);
    try {
      await copyFile(join(directory, path), part);
      // A member that did not stop may still be writing: only the version that was read counts.
      if (
        createHash("sha256")
          .update(await readFile(part))
          .digest("hex") !== sha256
      )
        throw new Error(`${path} changed while its version was kept`);
      await rename(part, join(versions, sha256));
    } finally {
      await rm(part, { force: true });
    }
  };

  const record = async (
    directory: string,
    before: SocietyWorkDirectorySnapshot | undefined,
    by: readonly string[],
    copy: boolean,
  ): Promise<void> => {
    try {
      const after = await read(directory);
      if (before === undefined || after === undefined)
        throw new Error("the folder could not be read");
      const found: SocietyReviewStep[] = [];
      for (const path of new Set([...before.entries.keys(), ...after.entries.keys()])) {
        const was = before.entries.get(path),
          is = after.entries.get(path);
        if (sameSocietyWorkDirectoryEntry(was, is)) continue;
        if (is?.kind === "file") await keep(directory, path, is.sha256);
        found.push({ by, path, before: was ?? null, after: is ?? null, ...(copy ? { copy } : {}) });
      }
      steps.push(...found);
    } catch {
      for (const id of by) unknown.add(id);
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
