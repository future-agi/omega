/**
 * How a yes to a script or tool of the project is written in the store of kept answers, and read back: its name, the
 * folder it is for and the print of what it ran. An earlier release compares the whole text with a command, so it asks.
 */
import { EXTRACTS } from "./yes-kinds.js";
import path from "node:path";
import { regExpExec, regExpTest } from "../own-fields.js";
import type { ApprovalRule } from "./approval-rules.js";
import type { AllowedFamily } from "./yes-kinds.js";

const RULE = /^(\S[^*@#]*) \* @(\/.*) #([0-9a-f]{64})$/u;

/** `./run.sh` and `node app/cli.js`: a file of the project. */
const SCRIPT_FILE = /^(?:\.\/|(?:node|tsx|ts-node|python3|ruby|php) )/u;

/** The rule for `family`; undefined when its folder cannot be written so that it reads back the same. */
export function familyRule(family: AllowedFamily): string | undefined {
  // Nobody sees when a script file changes, so its yes ends with the chat.
  if (family.name !== "node --test" && regExpTest(SCRIPT_FILE, family.name)) return undefined;
  // What they write over is looked at each time, and a yes to that ends with the chat too.
  if (regExpTest(EXTRACTS, family.name)) return undefined;
  const rule = `${family.name} * @${family.place} #${family.print}`;
  const back = family.place === family.ranIn ? readRule(rule) : undefined;
  const same =
    back !== undefined &&
    back.name === family.name &&
    back.place === family.place &&
    back.print === family.print;
  return same && !/\s\s|[^\S ]/u.test(rule) ? rule : undefined;
}

function readRule(pattern: string): AllowedFamily | undefined {
  const parts = regExpExec(RULE, pattern);
  const [name, place, print] = parts === null ? [] : parts.slice(1);
  if (name === undefined || place === undefined || print === undefined) return undefined;
  return path.normalize(place) === place ? { name, place, ranIn: place, print } : undefined;
}

/** The script or tool a kept rule stands for; undefined for every other rule. */
export function keptFamily(
  rule: Pick<ApprovalRule, "kind" | "pattern">,
): AllowedFamily | undefined {
  return rule.kind === "command-prefix" ? readRule(rule.pattern) : undefined;
}

export function keptFamilies(rules: readonly ApprovalRule[]): readonly AllowedFamily[] {
  return rules.flatMap((rule) => keptFamily(rule) ?? []);
}

/** Behind an answer that ends with the window: nobody could compare later what it was given for. */
export const UNTIL_CLOSED = "until you close Omega";

/** Which packages a project uses, and what the last installation of them left behind: an installation makes no commit. */
const PACKAGES = [
  ...[
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
  ],
  ...[".package-lock.json", ".pnpm/lock.yaml", ".yarn-state.yml", ".yarn-integrity"].map(
    (name) => `node_modules/${name}`,
  ),
  ...[
    "uv.lock",
    "poetry.lock",
    "Pipfile.lock",
    "Cargo.lock",
    "go.sum",
    "Gemfile.lock",
    "composer.lock",
  ],
];
const LARGEST_READ = 64 * 1024 * 1024;

function bytesOf(file: string): Buffer | undefined {
  const info = statSync(file, { throwIfNoEntry: false });
  if (info === undefined) return undefined;
  if (!info.isFile() || info.size > LARGEST_READ) throw new Error("no file to compare");
  return readFileSync(file);
}

/**
 * What a script in `folder` starts besides its own text, as one sum: the commit that is checked out, and the packages from this
 * folder up to the top of the repository. Undefined without git or a commit, and where they cannot be read: then nobody can say
 * later whether it is the same.
 */
export function projectState(folder: string): string | undefined {
  try {
    let top = folder;
    while (!existsSync(path.join(top, ".git"))) {
      if (path.dirname(top) === top) return undefined;
      top = path.dirname(top);
    }
    const commit = checkedOut(path.join(top, ".git"));
    if (commit === undefined) return undefined;
    const sum = createHash("sha256").update(`${commit}\n`);
    for (let at = folder; ; at = path.dirname(at)) {
      for (const name of PACKAGES) {
        const bytes = bytesOf(path.join(at, name));
        if (bytes === undefined) continue;
        const own = createHash("sha256").update(bytes).digest("hex");
        sum.update(`${JSON.stringify(path.join(at, name))} ${own}\n`);
      }
      if (at === top) return sum.digest("hex");
    }
  } catch {
    return undefined;
  }
}

/** The commit that is checked out, read from the files of git: `git` is `.git`, a folder or the file of a worktree. */
function checkedOut(git: string): string | undefined {
  const textOf = (file: string): string => bytesOf(file)?.toString("utf8").trimEnd() ?? "";
  let own = git;
  if (!statSync(git).isDirectory()) {
    const named = regExpExec(/^gitdir: (.+)$/u, textOf(git))?.[1];
    if (named === undefined) return undefined;
    own = path.resolve(path.dirname(git), named);
    if (placeElsewhere(own) !== undefined) return undefined;
  }
  const common = path.resolve(own, textOf(path.join(own, "commondir")));
  if (placeElsewhere(common) !== undefined) return undefined;
  const head = textOf(path.join(own, "HEAD"));
  const branch = regExpExec(/^ref: (refs\/\S+)$/u, head)?.[1];
  if (branch === undefined) return commitOf(head);
  if (branch.split("/").includes("..")) return undefined;
  const loose = textOf(path.join(common, branch));
  if (loose !== "") return commitOf(loose);
  const packed = textOf(path.join(common, "packed-refs")).split("\n");
  return commitOf(packed.find((line) => line.endsWith(` ${branch}`))?.split(" ")[0] ?? "");
}
const commitOf = (text: string): string | undefined =>
  regExpTest(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u, text) ? text : undefined;

/**
 * What must be the same for a yes to this script or tool to hold when the person opens the same chat again. Behind a fence only
 * its own text, which its print has. Without one what it starts as well, and only in a folder the person trusts. Undefined for a
 * yes that ends with the window: git, whose yes covers many commands, and a script file, whose changes nobody sees.
 */
export function keptFor(
  { name, place, ranIn }: AllowedFamily,
  { trustedFolder, fenced }: { readonly trustedFolder: boolean; readonly fenced: boolean },
): string | undefined {
  if (name === GIT_COMMANDS || place !== ranIn) return undefined;
  if (name !== "node --test" && regExpTest(SCRIPT_FILE, name)) return undefined;
  if (fenced) return "fenced";
  return trustedFolder ? projectState(place) : undefined;
}
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { GIT_COMMANDS } from "./git-work-card.js";
import { placeElsewhere } from "./other-computer.js";
