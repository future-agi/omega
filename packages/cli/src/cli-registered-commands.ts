import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Every top-level command `main()` dispatches, read out of main()'s own source.
 *
 * Deriving the list from the dispatch (rather than a second hand-kept list) is what makes the
 * guards that sweep it unable to fall behind the CLI: a command added to main() is swept the moment
 * it exists. `cli-command-help.test.ts` uses it to check every command answers `--help`;
 * `family-help-coverage.test.ts` uses it to check every family's commands reach `help --all`.
 */
export function registeredCommands(): string[] {
  const source = readFileSync(path.join(here, "cli-main.ts"), "utf8");
  const start = source.indexOf("export async function main(");
  const end = source.indexOf("throw new Error(`Unknown command: ${command}`);", start);
  if (start < 0 || end <= start) {
    throw new Error("cli-main.ts no longer exposes a findable main() dispatch to read commands from");
  }
  const names = [...source.slice(start, end).matchAll(/command === "([^"]+)"/g)].map((match) => match[1] ?? "");
  return [...new Set(names)].filter(
    (name) => name.length > 0 && !name.startsWith("-") && name !== "help" && name !== "version"
  );
}
