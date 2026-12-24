import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * The line for a refused read or write inside Omega's own folder (`~/.omega`, or `OMEGA_HOME`), or `undefined` for any
 * other error. The usual cause is one earlier run with sudo: it leaves files there that belong to root, and every later
 * command ended with a bare `EACCES: permission denied, lstat ...`. Windows has no owner to compare, so it gets none.
 */
export function omegaHomePermissionLine(
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
  uid: number | undefined = process.getuid?.(),
): string | undefined {
  if (uid === undefined || uid === 0 || !(error instanceof Error)) return undefined;
  const { code, path: refused } = error as NodeJS.ErrnoException;
  if ((code !== "EACCES" && code !== "EPERM") || typeof refused !== "string") return undefined;
  const chosen = env.OMEGA_HOME?.trim();
  const home = path.resolve(chosen ? chosen : path.join(homedir(), ".omega"));
  const file = path.resolve(refused);
  if (file !== home && !file.startsWith(home + path.sep)) return undefined;
  const shown = chosen ? '"$OMEGA_HOME"' : "~/.omega";
  return [file, home].some((entry) => belongsToAnother(entry, uid))
    ? `Omega cannot use its folder ${shown}: it belongs to another user, which happens when omega was once started with sudo.\nMake it yours again: sudo chown -R "$(id -u)" ${shown}`
    : `Omega cannot use its folder ${shown}: your user may not read and write there.\nAllow it: chmod -R u+rwX ${shown}`;
}

/** The error the command ends with: one that carries {@link omegaHomePermissionLine}, or `error` as it is. */
export function explainOmegaHomePermission(error: unknown): unknown {
  const line = omegaHomePermissionLine(error);
  return line === undefined ? error : new Error(line, { cause: error });
}

function belongsToAnother(entry: string, uid: number): boolean {
  try {
    return lstatSync(entry).uid !== uid;
  } catch {
    return false; // hidden by the folder above it, which is asked too
  }
}
