/**
 * The file list behind `@` in the full-screen chat. A folder is read once, names and kinds together, and only entries
 * that can be shown are checked against git's ignore rules and the sandbox's read rules. So a file is found by its name
 * in a folder of any size, and the list keeps up with the typing.
 */
import type { Sandbox } from "@omega/core";
import {
  classifyCompletionEntry,
  joinCompletionPath,
  type ChatCompletionListPathEntries,
  type ChatCompletionPathEntry,
} from "./input-completion.js";

/** The most entries one answer holds. After a full answer the caller asks again with the start of the name. */
export const MENTION_LIST_PAGE = 200;
/** How many names git is asked about at once when the first ones are all ignored. */
const IGNORE_CHECK_STEP = 5_000;
/** How many entries are checked at once, so a huge folder cannot fan out. */
const CHECK_CONCURRENCY = 32;

type FolderSandbox = Pick<Sandbox, "listFiles" | "listEntries" | "searchProtection">;

interface FolderEntry {
  readonly name: string;
  /** Absent for a link, and where the sandbox gives names only: reading the entry tells. */
  readonly kind?: "file" | "directory";
}

interface Folder {
  readonly entries: readonly FolderEntry[];
  /** The sandbox's rule for a path; absent when it cannot give one, so each entry is read to find out. */
  readonly refused?: (path: string) => Promise<boolean>;
}

/**
 * Lists a folder's files and folders, sorted by name, without what git ignores or the sandbox refuses to read; with
 * `namePrefix`, only the names that start with it. A call without it reads the folder anew; the calls that narrow the
 * same folder reuse that read. Rejects when the folder itself cannot be read.
 */
export function createMentionFolderLister(
  sandbox: FolderSandbox,
  ignoredPaths: (paths: readonly string[]) => Promise<ReadonlySet<string>>,
): ChatCompletionListPathEntries {
  let open: { readonly dir: string; readonly read: Promise<Folder> } | undefined;
  let latest = 0;
  return async (asked, namePrefix) => {
    const call = (latest += 1);
    const dir =
      asked
        .replace(/\\/g, "/")
        .replace(/^(?:\.\/+)+/, "")
        // The look-behind lets a long run of slashes be read once, not again from each slash.
        .replace(/(?<!\/)\/+$/, "") || ".";
    if (namePrefix === undefined || open?.dir !== dir)
      open = { dir, read: readFolder(sandbox, dir) };
    const { entries, refused } = await open.read;
    const named = entries.filter((entry) => entry.name.startsWith(namePrefix ?? ""));
    const shown: ChatCompletionPathEntry[] = [];
    let at = 0;
    // A newer call makes this one's answer useless, so it stops looking.
    while (at < named.length && shown.length < MENTION_LIST_PAGE && call === latest) {
      const step = named.slice(at, at + (at === 0 ? MENTION_LIST_PAGE : IGNORE_CHECK_STEP));
      at += step.length;
      const paths = step.map((entry) => joinCompletionPath(dir, entry.name));
      // Git and the sandbox answer side by side for the first names; later steps check only what git leaves.
      const [ignored, early] = await Promise.all([
        ignoredPaths(paths),
        at === step.length ? kindsOf(sandbox, step, paths, refused) : undefined,
      ]);
      const kept = step.flatMap((entry, index) =>
        ignored.has(paths[index]!) ? [] : [{ entry, index }],
      );
      const kinds = await (early ??
        kindsOf(
          sandbox,
          kept.map(({ entry }) => entry),
          kept.map(({ index }) => paths[index]!),
          refused,
          MENTION_LIST_PAGE - shown.length,
        ));
      kept.forEach(({ entry, index }, place) => {
        const kind = kinds[early === undefined ? place : index];
        if (kind !== undefined && kind !== "denied" && shown.length < MENTION_LIST_PAGE)
          shown.push({ name: entry.name, kind });
      });
    }
    return shown;
  };
}

type EntryKind = ChatCompletionPathEntry["kind"] | "denied";

/** The kind of each entry, a few at a time, until `enough` of them can be shown. */
async function kindsOf(
  sandbox: FolderSandbox,
  entries: readonly FolderEntry[],
  paths: readonly string[],
  refused: Folder["refused"],
  enough = entries.length,
): Promise<readonly EntryKind[]> {
  const kinds: EntryKind[] = [];
  let shown = 0;
  while (kinds.length < entries.length && shown < enough) {
    const from = kinds.length;
    const batch = await Promise.all(
      entries.slice(from, from + CHECK_CONCURRENCY).map(async ({ kind }, index) => {
        const path = paths[from + index]!;
        if (kind === undefined || refused === undefined)
          return classifyCompletionEntry(path, (rel) => sandbox.listFiles(rel));
        return (await refused(path)) ? ("denied" as const) : kind;
      }),
    );
    shown += batch.filter((kind) => kind !== "denied").length;
    kinds.push(...batch);
  }
  return kinds;
}

async function readFolder(sandbox: FolderSandbox, dir: string): Promise<Folder> {
  const byName = (left: FolderEntry, right: FolderEntry): number =>
    left.name.localeCompare(right.name);
  if (sandbox.listEntries === undefined || sandbox.searchProtection === undefined) {
    const names = await sandbox.listFiles(dir);
    return { entries: names.map((name) => ({ name })).sort(byName) };
  }
  const [listed, protection] = await Promise.all([
    sandbox.listEntries(dir, { maxFileMetadataEntries: 0 }),
    // A folder outside the workspace that the person added has no such rule here: its entries are read one by one.
    sandbox.searchProtection(dir).then(
      // An entry whose rule cannot be read is left out.
      (found) => (path: string) =>
        (found?.protectedPathOf(path) ?? Promise.resolve(undefined)).then(
          (rule) => rule !== undefined,
          () => true,
        ),
      () => undefined,
    ),
  ]);
  const entries = listed
    .map(
      ({ name, kind }): FolderEntry =>
        kind === "symlink" ? { name } : { name, kind: kind === "directory" ? kind : "file" },
    )
    .sort(byName);
  return { entries, ...(protection === undefined ? {} : { refused: protection }) };
}
