/**
 * A command that a project writes as one line, on Windows: for a hook and for the set-up of a worktree.
 *
 * cmd does not say no where it cannot work. From a folder on a network path it goes to the folder of Windows and runs the line there, and of two lines
 * it runs the first. A check that does nothing in silence is worse than none, so both are told here before anything starts.
 */
import path from "node:path";
import { spawnSync } from "../own-programs.js";

/** One line for the shell. cmd reads a line, not a list: /s takes this pair of quotes off again, and Node must not put a backslash before the line's own. */
export function asLine(line: string, env: NodeJS.ProcessEnv, cwd: string) {
  if (process.platform !== "win32") return { file: "/bin/sh", args: ["-c", line] };
  const cmd = Object.entries(env).find(([name]) => name.toUpperCase() === "COMSPEC")?.[1];
  return {
    file: cmd ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
    cwd: withoutPrefix(cwd),
  };
}

/** `C:\\x` for `\\\\?\\C:\\x`: cmd cannot stand in the second. */
const withoutPrefix = (folder: string): string =>
  folder.replace(/^[\\/]{2}[?.][\\/](?=[a-z]:[\\/])/iu, "");

/** Whether cmd would run a line somewhere else than in this folder. */
export const isNoPlaceForLine = (cwd: string): boolean =>
  process.platform === "win32" && /^[\\/]{2}/u.test(withoutPrefix(cwd));

/**
 * The lines of a text as the one line that cmd runs from its beginning to its end. Not whole: cmd would do something else with it than with a script, so
 * only the first line runs, as cmd does it by itself, and somebody has to be told. Behind `&` all that follows belongs to an `if`, a `for` or a comment, a
 * quote that is open holds the `&` too, and `%NAME%` is what it was before the first line.
 */
export function inOneLineForCmd(text: string): { readonly line: string; readonly whole: boolean } {
  const lines: string[] = [];
  let goesOn = false;
  for (const given of text.split(/\r?\n|\r/u)) {
    const line = given.trim();
    if (line === "" || (!goesOn && /^@?(?:rem(?=\s|$)|::)/iu.test(line))) continue;
    lines.push(goesOn ? `${(lines.pop() ?? "").slice(0, -1)}${line}` : line);
    goesOn = /(?:^|[^^])(?:\^\^)*\^$/u.test(line);
  }
  const [first = "rem", ...others] = lines;
  if (others.length === 0) return { line: first, whole: true };
  const takesMore = (line: string): boolean =>
    /(?:^|[&|(])\s*@?(?:(?:if|for|rem)\b|::)|\($/iu.test(line) ||
    (line.match(/"/gu) ?? []).length % 2 === 1;
  const isOnlyForScripts = (line: string): boolean =>
    /^[):]|\b(?:goto|setlocal)\b|\bcall\s+:/iu.test(line);
  const sets = lines.some((line) => /(?:^|[&|(@\s])(?:set|call)\b|\.(?:bat|cmd)\b/iu.test(line));
  const readsLater = (line: string): boolean =>
    /%(?:errorlevel|cd|date|time|random)[%:]/iu.test(line) || (sets && /%[^%\s]+%/u.test(line));
  if (lines.slice(0, -1).some(takesMore) || lines.some(isOnlyForScripts) || others.some(readsLater))
    return { line: first, whole: false };
  return { line: others.reduce((all, line) => all + between(all) + line, first), whole: true };
}

/** A first line that refuses has always refused, whatever stands behind it. The brackets keep what follows out of the `if`. */
const ENDS_AT_A_REFUSAL = "(if errorlevel 2 if not errorlevel 3 exit 2)";
/** What stands between `line` and the next one. No blank before `&`: it would become a part of what `set NAME=value` sets. */
function between(line: string): string {
  const sign = /(?:&&?|\|\|?)$/u.exec(line.replace(/\^./gu, "  "))?.[0];
  return sign === undefined
    ? `& ${ENDS_AT_A_REFUSAL}& `
    : sign === "&"
      ? ` ${ENDS_AT_A_REFUSAL}& `
      : " ";
}

/** Ending only cmd would leave what it started running. */
export function endWithAllItStarted(pid: number | undefined): void {
  if (pid === undefined) return;
  const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  spawnSync(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
}
