/**
 * One line, once: who comes from Claude Code, Codex or Cursor learns at the very first start that what they set up there can come over.
 * Only whether the settings of these tools are there is looked at; none is opened (`/import agents` does that, when it is typed).
 */
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { connectBaseHomeDir } from "../connect/store.js";
import { chattedBefore } from "../earlier-work.js";

/** Holds nothing that is needed: that it is there says that the line was shown, or that this person chatted here before. */
const TOLD_FILE = "bring-over-told";

/** Files that these tools have only when they were used, below the home folder. */
const TOOLS: readonly (readonly [name: string, files: readonly (readonly string[])[]])[] = [
  ["Claude Code", [[".claude.json"], [".claude", "settings.json"], [".claude", "CLAUDE.md"]]],
  [
    "Codex",
    [
      [".codex", "config.toml"],
      [".codex", "AGENTS.md"],
    ],
  ],
  ["Cursor", [[".cursor", "mcp.json"]]],
];

function isFile(file: string): boolean {
  try {
    const { size } = statSync(file);
    return size > 0;
  } catch {
    return false;
  }
}

/** The line for this start, or undefined: nothing was found, it was said before, or somebody chatted here before. */
export function bringOverLine(
  env: NodeJS.ProcessEnv,
  now: number = Date.now(),
): string | undefined {
  try {
    const omega = connectBaseHomeDir(env);
    const told = path.join(omega, TOLD_FILE);
    if (isFile(told)) return undefined;
    const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
    const found = TOOLS.filter(([, files]) =>
      files.some((file) => isFile(path.join(home, ...file))),
    ).map(([name]) => name);
    if (found.length === 0) return undefined;
    const isNew = !chattedBefore(now, env);
    mkdirSync(omega, { recursive: true, mode: 0o700 });
    writeFileSync(told, `${new Date(now).toISOString()}\n`, { mode: 0o600 });
    if (!isNew) return undefined;
    const names =
      found.length === 1 ? found[0]! : `${found.slice(0, -1).join(", ")} and ${found.at(-1)!}`;
    return `You use ${names} here too. /import agents shows what can come over.`;
  } catch {
    return undefined; // a home that cannot be written would hear it at every start
  }
}
