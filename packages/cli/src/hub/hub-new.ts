/**
 * `omega hub new <id>`: scaffold an entry from the template for its kind, or remix an existing entry
 * with `--from <id>` (copies its files, sets `remix_of`, resets `added`, `featured` and the `checked`
 * stamps). Without `--author` it writes `your-github-handle`, which `omega hub check` refuses until
 * you change it.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ID, KINDS, PLACEHOLDER_AUTHOR, remixFiles, scaffoldFiles, todayUtc, type HubKind } from "@omega/hub";

export interface HubNewOptions {
  readonly kind?: string;
  readonly from?: string;
  readonly author?: string;
  /** The folder the entry goes in (default: the checkout's hub folder). */
  readonly dir: string;
  /** The folder `--from` ids are read from. */
  readonly sourceHubDir: string;
  readonly today?: string;
}

export function newCommand(id: string, options: HubNewOptions, out: (text: string) => void): number {
  if (!ID.test(id)) {
    out(`"${maskEchoedValue(id)}" is not a hub id: 3-40 lowercase letters, digits and hyphens, starting with a letter.\n`);
    return 2;
  }
  const kind = options.kind ?? "agent";
  if (options.from === undefined && !KINDS.includes(kind as HubKind)) {
    out(`--kind takes one of ${KINDS.join(", ")}.\n`);
    return 2;
  }
  const target = path.join(options.dir, id);
  if (existsSync(target) && readdirSync(target).length > 0) {
    out(`${target} already exists. Pick another id.\n`);
    return 1;
  }
  const author = options.author ?? PLACEHOLDER_AUTHOR;
  const added = options.today ?? todayUtc();
  let files: { rel: string; content: string | Buffer }[]; // a remix's copied files are Buffers, written unchanged
  try {
    if (options.from !== undefined) {
      const source = path.join(options.sourceHubDir, options.from);
      if (!existsSync(source)) {
        out(`No hub entry "${options.from}" to remix. See omega hub list.\n`);
        return 3;
      }
      files = remixFiles(source, { id, author, added });
    } else {
      files = scaffoldFiles({ id, kind: kind as HubKind, author, added });
    }
  } catch (error) {
    out(`${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  for (const file of files) {
    const to = path.join(target, file.rel);
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, file.content);
  }
  out(`Wrote ${files.length} files to ${target}${options.from ? ` (a remix of ${options.from})` : ` (${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} entry)`}.\n`);
  out("Next:\n");
  if (author === PLACEHOLDER_AUTHOR) out(`  set author.github in ${path.join(target, "omega.hub.json")} to your GitHub handle\n`);
  out(`  edit the code and README.md, then record the demo and run every check:\n  omega hub check ${id} --record\n`);
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedValue } from "../environment-variable-name.js";
