// `omega dev` output that is not a terminal (these tests read it through a pipe) leaves the key out of each link; the
// key itself is in the project's key file, `<project>/.omega/studio.key` (0600), the project being omega dev's cwd here.
import { readFileSync } from "node:fs";
import path from "node:path";

/** The Studio key `omega dev` keeps for the project in `dir`. */
export function devKeyIn(dir: string): string {
  return readFileSync(path.join(dir, ".omega", "studio.key"), "utf8").trim();
}
