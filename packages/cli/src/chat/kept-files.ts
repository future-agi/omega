/**
 * Nothing that a person was told about goes away with the chat.
 *
 * The commands of a chat have a folder of their own for what they need in between (`$TMPDIR`, `omega-tmp-…`), and Omega
 * deletes it when the chat ends. On 26 December 2026 an agent saved "my changes that are not committed" as a patch in it, took
 * the changes back with `git reset --hard` and `git clean`, and named the place in its answer. That was the only copy of the
 * person's work, and it was gone with the window.
 *
 * So a copy is made at once, while the chat goes on: no end of the program, no closed window and no crash comes in between.
 *  1. An answer names a file or a folder that lies there: this one is kept.
 *  2. A command threw work away (`git reset --hard`, `git clean`, `git apply -R`, …), Omega's or a typed one: everything that lies
 *     in that folder at that moment is kept, whether anybody names it or not, and however the command ended. Only caches, logs
 *     and empty files are not.
 *  3. What was kept once is looked at again after every step and at the end. A copy that the person was told of is never taken
 *     away or changed, unless the file has only grown; another text gets a copy of its own.
 * A chat that is opened again says once more what was kept in it. What else lies there goes with the chat, as before.
 */
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OmegaRuntime } from "@omega/core";
import { ownField, regExpMatch, regExpTest } from "../own-fields.js";
import { omegaHomeDirectory } from "../telemetry/config.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { commandLineFromArgs, contentToText } from "./utils.js";

/** The folders that core deletes when the process ends (core sandbox-temp-directory.ts). */
const HELD = Symbol.for("@omega/core/sandbox-temp-directories");
function heldFolders(): readonly string[] {
  const holder = (process as unknown as Record<symbol, { readonly held?: unknown } | undefined>)[
    HELD
  ];
  const held = holder === undefined ? undefined : ownField(holder, "held");
  return held instanceof Set ? [...(held as Set<string>)] : [];
}

/** Above this nothing is copied by itself: the person is told instead. All copies of a program together. */
const MOST_BYTES = 500 * 1024 * 1024;
const MOST_FILES = 5_000;
/** So many entries of a folder are looked at for one answer. */
const MOST_ENTRIES = 5_000;

/** What programs put there for themselves, and what a command prints: it can be made again. */
const CACHE =
  /^(?:\.|npm-cache$|node-compile-cache|v8-compile-cache|omega-|tsx-|vitest-|jest[_-]|pytest-|playwright|puppeteer|go-build|pip-)|\.(?:log|out|err|pid|lock|sock|tmp)$/u;
/** Comes back by itself, or lies in the project. */
const COMES_BACK: ReadonlySet<string> = new Set(["node_modules", ".git"]);

/**
 * A command after which something that was in no commit can be gone. `git checkout main`, `git checkout -b fix`, `git restore
 * --staged` and `git rm --cached` leave the files as they are.
 */
const THROWS_AWAY: readonly RegExp[] = [
  /\bgit\b[^;&|\n]*?\s(?:clean|reset\s[^;&|\n]*--(?:hard|merge|keep)|stash\s+(?:drop|clear)|apply\s[^;&|\n]*(?:-R\b|--reverse))/u,
  /\bgit\b[^;&|\n]*?\s(?:checkout|switch)(?=[^;&|\n]*(?:\s--\s|\s\.(?:\s|$)|\s-f\b|--force|--discard-changes|--(?:ours|theirs)|\.\w+(?:\s|["';&|]|$)))/u,
  /\bgit\b[^;&|\n]*?\srestore\s(?!(?=[^;&|\n]*(?:--staged|-S\b))(?![^;&|\n]*(?:--worktree|-W\b)))/u,
  /\bgit\b[^;&|\n]*?\srm\s(?![^;&|\n]*--cached)/u,
  /\bgit\b[^;&|\n]*?\s(?:show|cat-file)\s[^;&|\n]*[^>]>\s*[^>&\s]/u,
  /\bpatch\s[^;&|\n]*(?:-R\b|--reverse)/u,
];
const throwsAway = (line: string): boolean =>
  THROWS_AWAY.some((pattern) => regExpTest(pattern, line));

/** Names in a text that only files have, without their place: `a.diff`, not `out` and not `src/a.js`. */
const FILE_NAMES = /[^\s"'`()<>[\]{},;:*|]+\.[A-Za-z][A-Za-z0-9]{1,9}(?![\w/\\-])/gu;

/** The text of an answer, as far as it is about files. */
interface Named {
  /** `omega-tmp-x1/a.patch`, `$TMPDIR/a.patch`. */
  byPlace(folder: string, place: string): boolean;
  /** The bare names in it, but none of a file that lies in the project: `package.json` alone is that one. */
  readonly bare: ReadonlySet<string>;
}

function namedBy(text: string): Named {
  const bare = new Set(
    (regExpMatch(text, FILE_NAMES) ?? []).filter(
      (name) => !/[\\/]/u.test(name) && !name.startsWith(".") && !existsSync(path.resolve(name)),
    ),
  );
  return {
    byPlace: (folder, place) =>
      [path.basename(folder), "$TMPDIR", "${TMPDIR}", "%TEMP%", "$env:TEMP"].some(
        (front) => text.includes(`${front}/${place}`) || text.includes(`${front}\\${place}`),
      ),
    bare,
  };
}

function entriesOf(folder: string) {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** The places in `folder` that a text names, the deepest of each. `isOwn`: no other chat has commands in this folder. */
function namedIn(text: string, folder: string, isOwn: boolean): readonly string[] {
  const named = namedBy(text);
  const found: string[] = [];
  const mentionsPlace = named.byPlace(folder, "");
  if (!mentionsPlace && (!isOwn || named.bare.size === 0)) return found;
  let looked = 0;
  const look = (at: string, depth: number): boolean => {
    let hit = false;
    for (const entry of entriesOf(path.join(folder, at))) {
      if ((looked += 1) > MOST_ENTRIES) break;
      const place = path.join(at, entry.name);
      const isNamed =
        (mentionsPlace && named.byPlace(folder, place)) ||
        (isOwn && entry.isFile() && named.bare.has(entry.name));
      if (entry.isFile() && isNamed) found.push(place);
      else if (entry.isDirectory() && !COMES_BACK.has(entry.name) && depth < 4) {
        const isInside = look(place, depth + 1);
        if (isNamed && !isInside) found.push(place);
        hit ||= isInside;
      }
      hit ||= isNamed;
    }
    return hit;
  };
  look("", 0);
  return found;
}

interface Weight {
  readonly bytes: number;
  readonly files: number;
  readonly newest: number;
}

/** What a file or a folder holds, without links; undefined when there is nothing to copy. */
function weigh(source: string): Weight | undefined {
  const stat = lstatSync(source);
  if (stat.isFile()) return { bytes: stat.size, files: 1, newest: stat.mtimeMs };
  if (!stat.isDirectory()) return undefined;
  let all: Weight = { bytes: 0, files: 0, newest: 0 };
  for (const name of readdirSync(source)) {
    if (COMES_BACK.has(name)) continue;
    if (all.files > MOST_FILES || all.bytes > MOST_BYTES) break;
    const part = weigh(path.join(source, name));
    if (part !== undefined)
      all = {
        bytes: all.bytes + part.bytes,
        files: all.files + part.files,
        newest: Math.max(all.newest, part.newest),
      };
  }
  return all;
}

const PART = 1024 * 1024;
/** Never through a link, also not one that a command puts there in this moment. Windows has no such flag. */
const READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/** Copies a file or a folder, no links. Only the person can read the copy, and nothing is written over. */
function copy(source: string, to: string, failed: (part: string) => void): void {
  if (lstatSync(source).isDirectory()) {
    mkdirSync(to, { mode: 0o700 });
    for (const entry of entriesOf(source)) {
      if (!(entry.isFile() || entry.isDirectory()) || COMES_BACK.has(entry.name)) continue;
      const part = path.join(source, entry.name);
      try {
        copy(part, path.join(to, entry.name), failed);
      } catch {
        // One file that cannot be read does not cost the others.
        failed(part);
      }
    }
    return;
  }
  const from = openSync(source, READ);
  try {
    const target = openSync(to, "wx", 0o600);
    try {
      const part = Buffer.allocUnsafe(PART);
      for (let read = readSync(from, part); read > 0; read = readSync(from, part))
        for (let done = 0; done < read; ) done += writeSync(target, part, done, read - done);
    } finally {
      closeSync(target);
    }
    chmodSync(to, fstatSync(from).mode & 0o700);
  } finally {
    closeSync(from);
  }
}

/** Whether the file `older` is word for word the beginning of the file `newer`, as with a log that grows. */
function isBeginningOf(older: string, newer: string): boolean {
  const files: number[] = [];
  try {
    for (const file of [older, newer]) files.push(openSync(file, READ));
    const [a, b] = files as [number, number];
    const [one, two] = [Buffer.allocUnsafe(PART), Buffer.allocUnsafe(PART)];
    for (let at = 0; ; ) {
      const read = readSync(a, one, 0, PART, at);
      if (read === 0) return true;
      if (
        readSync(b, two, 0, read, at) !== read ||
        !one.subarray(0, read).equals(two.subarray(0, read))
      )
        return false;
      at += read;
    }
  } catch {
    return false;
  } finally {
    for (const file of files) closeSync(file);
  }
}

const codeOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null
    ? ownField(error as { code?: unknown }, "code")
    : undefined;

/** Copies `source` into `folder` under its own name, or the next one that is free: `a.patch`, `a-2.patch`. */
function copyInto(folder: string, source: string, failed: (part: string) => void): string {
  const { name, ext } = path.parse(source);
  for (let count = 1; ; count += 1) {
    const to = path.join(folder, `${name}${count === 1 ? "" : `-${count}`}${ext}`);
    if (existsSync(to)) continue;
    try {
      copy(source, to, failed);
      return to;
    } catch (error) {
      if (codeOf(error) === "EEXIST") continue;
      rmSync(to, { recursive: true, force: true });
      throw error;
    }
  }
}

function today(): string {
  const now = new Date();
  const two = (part: number): string => String(part).padStart(2, "0");
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

interface Kept {
  /** Where the newest copy lies. */
  readonly to: string;
  /** The person was told of this copy. */
  readonly isTold: boolean;
  /** How the file was when it was copied. */
  readonly state: string;
  readonly bytes: number;
}

/** The newest copy of each file, by the place it came from, for this program. */
const kept = new Map<string, Kept>();
/** Every copy that lies there, and what could not be copied. */
const copies = new Set<string>();
const lost = new Set<string>();
/** What a run has kept and nobody has read yet, by the id of the run. */
interface News {
  readonly copies: Set<string>;
  readonly lost: Set<string>;
}
const untold = new Map<string, News>();

const inPlainPlace = (file: string): string => {
  const home = os.homedir();
  return home !== "" && file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
};

/** The lines for the person; undefined for nothing. */
function linesFor(places: readonly string[], failed: readonly string[]): string | undefined {
  const [first] = places;
  const folder = first === undefined ? "" : path.dirname(first);
  const said =
    places.length > 1 && places.every((place) => path.dirname(place) === folder)
      ? `${places.map((place) => path.basename(place)).join(", ")} in ${inPlainPlace(folder)}`
      : places.map(inPlainPlace).join(", ");
  const lines = [
    ...(first === undefined
      ? []
      : [
          `Kept for you: ${said}. The place ${places.length === 1 ? "it was" : "they were"} in is emptied when you leave.`,
        ]),
    ...failed.map((what) => `Not kept: ${what}. It is gone when you leave.`),
  ];
  return lines.length === 0 ? undefined : sanitizeExternalTerminalText(lines.join("\n"));
}

/** What the run with this id kept, in a line for the person, once. Without an id, what every run kept: after a stop. */
export function keptLine(runId?: string): string | undefined {
  const ids = runId === undefined ? [...untold.keys()] : [runId];
  const news = ids.flatMap((id) => untold.get(id) ?? []);
  for (const id of ids) untold.delete(id);
  return linesFor(
    news.flatMap(({ copies: places }) => [...places]),
    news.flatMap(({ lost: failed }) => [...failed]),
  );
}

/** Who keeps something: the run, its chat and the home it belongs to. */
interface For {
  readonly runId: string;
  readonly chat?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Other chats run in this program too, as in `omega web`. */
  readonly isShared?: boolean | undefined;
}

const keptFolder = (env: NodeJS.ProcessEnv): string => path.join(omegaHomeDirectory(env), "kept");
/** Which chat kept what, a line of JSON for each copy that the person was told of. */
const listOf = (env: NodeJS.ProcessEnv): string => path.join(keptFolder(env), "chats.jsonl");

function tell({ runId, chat, env }: For, to: string): void {
  const news = untold.get(runId) ?? { copies: new Set<string>(), lost: new Set<string>() };
  untold.set(runId, news);
  news.copies.add(to);
  try {
    if (chat !== undefined)
      appendFileSync(listOf(env), `${JSON.stringify({ chat, to })}\n`, { mode: 0o600 });
  } catch {
    // The copy is there, and this chat says where.
  }
}

function tellOfLoss({ runId }: For, what: string): void {
  if (lost.has(what)) return;
  lost.add(what);
  const news = untold.get(runId) ?? { copies: new Set<string>(), lost: new Set<string>() };
  untold.set(runId, news);
  news.lost.add(what);
}

/** For a chat that is opened again: what was kept in it and is still there. */
export function keptInChat(chat: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const rows = readFileSync(listOf(env), "utf8").split("\n");
    const places = new Set<string>();
    for (const row of rows) {
      const said = row.includes(chat) ? (JSON.parse(row) as { chat?: unknown; to?: unknown }) : {};
      const to = ownField(said, "to");
      if (ownField(said, "chat") === chat && typeof to === "string" && existsSync(to))
        places.add(to);
    }
    return places.size === 0
      ? undefined
      : sanitizeExternalTerminalText(
          `Kept for you in this chat: ${[...places].map(inPlainPlace).join(", ")}`,
        );
  } catch {
    return undefined;
  }
}

/** The bytes of the copies that lie there; one that a newer copy takes the place of does not count any more. */
let bytesKept = 0;

/** Whether the person was told of a folder that holds this file, with the file in it. */
const isInAKeptFolder = (source: string): boolean =>
  [...kept].some(
    ([from, { to, isTold }]) =>
      isTold &&
      source.startsWith(from + path.sep) &&
      existsSync(path.join(to, path.relative(from, source))),
  );

function keep(source: string, whose: For, isTold: boolean): void {
  const before = kept.get(source);
  if (before === undefined && isInAKeptFolder(source)) return;
  try {
    const weight = weigh(source);
    // An empty file holds nobody's work, and must not take the place of one that did.
    if (weight === undefined || weight.bytes === 0) return;
    const state = `${weight.bytes} ${weight.files} ${weight.newest}`;
    let now = before;
    if (state !== before?.state) {
      const takesItsPlace =
        before !== undefined && (!before.isTold || isBeginningOf(before.to, source));
      const withIt = bytesKept + weight.bytes - (takesItsPlace ? before.bytes : 0);
      if (withIt > MOST_BYTES || weight.files > MOST_FILES)
        return tellOfLoss(whose, `${source} (too large to copy by itself)`);
      const folder = path.join(keptFolder(whose.env), today());
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      let to = copyInto(folder, source, (part) =>
        tellOfLoss(whose, `${part} (it could not be copied)`),
      );
      bytesKept = withIt;
      if (takesItsPlace) to = moveTo(before.to, to);
      copies.add(to);
      now = { to, isTold: before?.isTold === true && to === before.to, state, bytes: weight.bytes };
    }
    if (now === undefined) return;
    if (isTold && !now.isTold) {
      tell(whose, now.to);
      now = { ...now, isTold };
    }
    kept.set(source, now);
  } catch (error) {
    // Gone in between: there is nothing to say about it.
    if (codeOf(error) !== "ENOENT") tellOfLoss(whose, `${source} (it could not be copied)`);
  }
}

/** Puts the newer copy where the older one lies, and says where it lies then. */
function moveTo(older: string, newer: string): string {
  try {
    if (lstatSync(newer).isDirectory()) rmSync(older, { recursive: true, force: true });
    renameSync(newer, older);
    return older;
  } catch {
    return newer;
  }
}

/** Everything in the folders of the commands, but no caches. Where several chats have folders, nobody knows whose they are. */
function keepAll(whose: For): void {
  const folders = heldFolders();
  if (whose.isShared === true && folders.length > 1) return;
  for (const folder of folders)
    for (const entry of entriesOf(folder))
      if ((entry.isFile() || entry.isDirectory()) && !regExpTest(CACHE, entry.name))
        keep(path.join(folder, entry.name), whose, true);
}

/** What was kept may have changed since. */
function lookAgain(whose: For): void {
  for (const source of kept.keys()) keep(source, whose, false);
}

/** Before and after a command that the person typed: a line that throws work away does it for them as well. */
export function keptWithTyped(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const whose: For = { runId: "typed", env };
  if (throwsAway(command)) keepAll(whose);
  lookAgain(whose);
  if (copies.size > 0) atTheEnd(whose);
  return keptLine(whose.runId);
}

/** A line of git that throws work away and has not come back yet, by its call. */
const underWay = new Map<string, For>();
let saysItAtTheEnd = false;

/**
 * The end of the program, before the folder is deleted: a line of git that was still running is taken for one that has thrown work
 * away, and what was kept is looked at once more. A person who left before the line came reads it above their next prompt.
 */
function atTheEnd(whose: For): void {
  if (saysItAtTheEnd) return;
  saysItAtTheEnd = true;
  process.prependOnceListener("exit", () => {
    try {
      for (const one of underWay.values()) keepAll(one);
      lookAgain(whose);
      const lines = linesFor([...copies], [...lost]);
      if (lines !== undefined) process.stderr.write(`${lines}\n`);
    } catch {
      // The window is gone. What was copied lies where it lies.
    }
  });
}

/** From now on what an answer of `runtime` names, and what lay beside work that was thrown away, outlives the chat. */
export function keepWhatIsTold(
  runtime: OmegaRuntime,
  env: NodeJS.ProcessEnv = process.env,
  isShared = false,
): void {
  const run = runtime.run.bind(runtime);
  runtime.run = async (agent, input, options) => {
    const own = new Set<string>();
    const whoseIs = (context: { readonly runId: string; readonly sessionId?: string }): For => ({
      runId: context.runId,
      chat: ownField(context, "sessionId"),
      env,
      isShared,
    });
    try {
      return await run(agent, input, {
        ...options,
        onModelResponse: async (response, context) => {
          const text = contentToText(response.content);
          const whose = whoseIs(context);
          if (text !== "") {
            const folders = heldFolders();
            for (const folder of folders)
              for (const place of namedIn(text, folder, !isShared || folders.length === 1))
                keep(path.join(folder, place), whose, true);
            if (kept.size > 0) atTheEnd(whose);
          }
          await options?.onModelResponse?.(response, context);
        },
        onToolExecutionStarted: async (call, context) => {
          if (throwsAway(commandLineFromArgs(call.arguments))) {
            const id = String(call.id);
            own.add(id);
            underWay.set(id, whoseIs(context));
            atTheEnd(whoseIs(context));
            // Before it runs: whoever stops it in the middle, or kills the program, has the copy already.
            keepAll(whoseIs(context));
          }
          await options?.onToolExecutionStarted?.(call, context);
        },
        onToolResult: async (result, context) => {
          // However it ended: the tests behind `git reset --hard` in the same line can have failed.
          if (underWay.delete(String(context.call.id))) keepAll(whoseIs(context));
          lookAgain(whoseIs(context));
          return await options?.onToolResult?.(result, context);
        },
      });
    } finally {
      // Stopped in the middle of such a line.
      for (const id of own) {
        const left = underWay.get(id);
        if (underWay.delete(id) && left !== undefined) keepAll(left);
      }
    }
  };
}
