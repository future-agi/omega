/**
 * Each argument as Chromium's command line reads it (`base::CommandLine`): `--name=value` or `-name=value` is a
 * switch, anything else and everything after a bare `--` is not (undefined). Names are case-insensitive on Windows
 * only. When a switch repeats, Chromium applies the last one.
 */
export function chromiumSwitches(args: readonly string[]): ReadonlyArray<{ readonly name: string; readonly value: string } | undefined> {
  let ended = false;
  return args.map((argument) => {
    if (ended) return undefined;
    if (argument === "--") {
      ended = true;
      return undefined;
    }
    const match = /^--?([^=-][^=]*)(?:=([\s\S]*))?$/u.exec(argument);
    if (match === null) return undefined;
    return { name: process.platform === "win32" ? match[1]!.toLowerCase() : match[1]!, value: match[2] ?? "" };
  });
}
