// The run file an older `omega dev` or `omega workflow run` wrote (--legacy-store, else .omega/studio-runs.json): one concern.
// Studio only reads it, beside its own store. One that cannot be read, such as a file encrypted on another computer, must not
// take Studio's own runs away with it: it is left out, and the start says so and names both ways out.

import path from "node:path";
import { LegacyStudioRuns } from "@omega/studio";
import { maskCaughtErrorText } from "../environment-variable-name.js";

/** The old run file at `location`, or undefined when there is none, or when it cannot be read (`print` then gets the line). */
export async function oldRunFile(
  location: string,
  root: string,
  print?: (line: string) => void,
): Promise<LegacyStudioRuns | undefined> {
  const runs = LegacyStudioRuns.find(location);
  if (runs === undefined) return undefined;
  try {
    await runs.list();
    return runs;
  } catch (error) {
    const inside = path.relative(root, location),
      name =
        inside.startsWith("..") || path.isAbsolute(inside)
          ? location
          : inside.split(path.sep).join("/");
    const why = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
    print?.(
      `The runs in the old run file ${name} are left out, all others are there. ${why} To start without this line, move that file away.`,
    );
    return undefined;
  }
}
