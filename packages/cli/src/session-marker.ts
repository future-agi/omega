/**
 * The file that says "process <pid> runs from this copy of omega": `.omega-sessions/<pid>` beside omega.mjs. An update
 * keeps every copy that has a live one (update/ready-copy.ts). The launcher (scripts/launcher-env-file.mjs) writes it
 * for each `omega` command; this does it for a process omega starts from omega.mjs itself (a service, a worker), whose
 * title hides the path. A ready copy lies inside npm's copy, and an older updater looks only there, so both get one.
 *
 * Builtins only: the bin loads it before anything else. Like the launcher, a process that may not write its marker names
 * the copy in its title, which the updater reads too.
 */
import {
  chmodSync,
  lchownSync,
  mkdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/** The directories that get a marker for a process running from `dir`. */
export function markerDirs(dir: string): readonly string[] {
  const at = dir.indexOf(`${path.sep}.omega-ready${path.sep}`);
  return [dir, ...(at > 0 ? [dir.slice(0, at)] : [])].map((copy) =>
    path.join(copy, ".omega-sessions"),
  );
}

export function markSession(entry: string): void {
  if (path.basename(entry) !== "omega.mjs") return; // a source checkout
  for (const dir of markerDirs(path.dirname(entry))) {
    const file = path.join(dir, String(process.pid));
    try {
      if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) {
        // As open as the package, and its owner's: every account that starts this copy leaves its marker here.
        const { uid, gid, mode } = statSync(path.dirname(dir));
        if (process.getuid?.() === 0) lchownSync(dir, uid, gid);
        chmodSync(dir, mode & 0o777);
      }
      rmSync(file, { force: true }); // left by a process that had this pid; a link here is never followed
      writeFileSync(file, "", { flag: "wx", mode: 0o600 });
      process.once("exit", () => {
        try {
          unlinkSync(file);
        } catch {
          /* gone */
        }
      });
    } catch {
      if (process.platform !== "win32") process.title = `omega ${path.dirname(entry)}`;
    }
  }
}
