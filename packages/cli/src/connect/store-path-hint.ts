import { homedir } from "node:os";
import path from "node:path";
import { regExpTest } from "../own-fields.js";

const LONG_RUN = /[A-Za-z0-9+/=_-]{16,}/g;
const PLAIN_PATH = /^[\w@%+=:,./-]+$/u;

/** While connect.json cannot be used, output shows such a run as [redacted], because it may be a saved key. */
function wouldBeMasked(text: string): boolean {
  return (text.match(LONG_RUN) ?? []).some(
    (run) => regExpTest(/[A-Za-z]/, run) && regExpTest(/[0-9]/, run),
  );
}

/** `file` below `dir` with forward slashes, or undefined when it is somewhere else. */
function below(dir: string, file: string): string | undefined {
  const rest = path.relative(dir, file);
  return rest === "" || path.isAbsolute(rest) || rest.split(path.sep)[0] === ".."
    ? undefined
    : rest.split(path.sep).join("/");
}

/**
 * The path of a store file as a person can type it into a shell: in full, and quoted where it needs that. A full path
 * that the output would show as [redacted] is named from the home folder (`~/.omega/…`) or through OMEGA_HOME.
 */
export function typableStorePath(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (wouldBeMasked(file)) {
    const override = env.OMEGA_HOME?.trim();
    const inHome = below(path.join(home, ".omega"), file);
    if (inHome !== undefined && regExpTest(PLAIN_PATH, inHome)) return `~/.omega/${inHome}`;
    const inOverride = override ? below(path.resolve(override), file) : undefined;
    if (inOverride !== undefined && regExpTest(PLAIN_PATH, inOverride))
      return `"$OMEGA_HOME"/${inOverride}`;
  }
  return process.platform === "win32" || regExpTest(PLAIN_PATH, file)
    ? file
    : `'${file.replaceAll("'", "'\\''")}'`;
}
