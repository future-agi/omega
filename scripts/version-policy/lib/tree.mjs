/**
 * Where the release dry-run reads the repository from (fix round 6, finding 1).
 *
 * A maintainer runs the dry-run on a checkout: `workingTree(root)` reads the files as they are now
 * and plans from HEAD. The pull-request gate runs the same dry-run at the commit a recorded release
 * names: `commitTree(root, commit)` reads every file as that commit holds it, and plans from that
 * commit, so a release enters the record only where the plan made there agrees with it.
 *
 * Both readers answer the same two questions, and nothing else of the repository is read:
 *   read(file)      the file's text, or null when there is no such file;
 *   list(directory) the repository-relative paths of the files in it (the working tree lists one
 *                   level, the commit every level; the callers keep only direct children).
 * `head` is what the dry-run plans from (an ancestor check names it), `where` says so in messages.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { listFilesAt, readFileAt, resolveCommit } from "./git.mjs";

/** The checkout at `root`, planned from HEAD. */
export function workingTree(root) {
  return {
    root,
    commit: null,
    head: "HEAD",
    where: "in the working tree",
    read(file) {
      const full = path.join(root, file);
      return existsSync(full) && statSync(full).isFile() ? readFileSync(full, "utf8") : null;
    },
    list(directory) {
      try {
        return readdirSync(path.join(root, directory)).map((name) => `${directory}/${name}`);
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
    }
  };
}

/** The tree of `commit` (any ref; resolved once), planned from that commit. */
export function commitTree(root, commit) {
  const full = resolveCommit(root, commit);
  return {
    root,
    commit: full,
    head: full,
    where: `at ${full.slice(0, 12)}`,
    read: (file) => readFileAt(root, full, file),
    list: (directory) => listFilesAt(root, full, directory)
  };
}

/** A JSON file of `tree`, parsed; an error names the file when it is missing or malformed. */
export function readTreeJson(tree, file) {
  const text = tree.read(file);
  if (text === null) throw new Error(`${file}: missing${tree.commit ? ` ${tree.where}` : ""}`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file}${tree.commit ? ` ${tree.where}` : ""}: ${error.message}`);
  }
}
