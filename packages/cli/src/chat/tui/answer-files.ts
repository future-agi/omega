/**
 * A file that Omega names, in an answer or in the row that closes a turn, opens with a click.
 *
 * The words of the model give only the name. What stands on the screen is that name and never a label that says something
 * else, and an address is made here alone, for a file that this module has just looked up: the real path of a plain file or a
 * folder. Omega looks only into the folders of the chat, the person's home without its hidden folders, and the folder for
 * temporary files. What a click could start does not open by itself: its folder opens. Another program can put something else
 * in the place of a file after the look; nobody can close that, so each new drawing looks again.
 *
 * An address goes to a terminal that is known to open one, on the computer in front of the person, and nowhere else: not over
 * SSH, not through tmux, not on Windows. There the whole path stands as text.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { placeElsewhere } from "../other-computer.js";
import { sanitizeLinkUrl } from "./markdown-format.js";

/** What a look found. `href` is missing where no link can be made: then `full` stands on the screen, for the terminal's own click. */
export interface FileLink {
  readonly full: string;
  readonly href?: string;
}
export type FindFile = (name: string) => FileLink | undefined;
/** All that a look says. */
interface Look extends FileLink {
  readonly real: string;
  readonly isFolder: boolean;
  readonly showsItself: boolean;
  readonly isToLookAt: boolean;
}

/** Signs that nobody sees, that move the cursor or that turn the direction of a name. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}]/u;
const LINE = /(?::(\d{1,7})(?::\d{1,7})?|#L(\d{1,7})(?:-L?\d{1,7})?)$/u;
const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;
const DRIVE = /^[a-z]:[\\/]/iu;

/**
 * The name in the address of a link when that is a file: `~/a.csv` for `sandbox:~/a.csv` and `file:///…`, `src/a.ts:12` for
 * `src/a.ts#L12`. Undefined for every other address, for a file on another computer, and for a name with hidden signs.
 */
export function fileOfAddress(address: string): string | undefined {
  let name = address.trim().replace(/^<(.*)>$/u, "$1");
  const scheme = /^(?:sandbox|file|attachment):/iu.exec(name)?.[0];
  if (scheme !== undefined) {
    name = name.slice(scheme.length);
    if (name.startsWith("//")) {
      const host = /^\/\/([^\\/]*)/u.exec(name)![1]!;
      if (host !== "" && host !== "~" && host.toLowerCase() !== "localhost") return undefined;
      name = name.slice(host === "~" ? 2 : 2 + host.length);
    }
    try {
      name = decodeURIComponent(name);
    } catch {
      // A plain "%" in a name: it is meant as it stands.
    }
    name = name.replace(/^\/(?=~\/|[a-z]:[\\/])/iu, "");
  } else if (name.startsWith("#") || (SCHEME.test(name) && !DRIVE.test(name))) return undefined;
  name = name.replace(LINE, (_all, first?: string, second?: string) => `:${first ?? second ?? ""}`);
  return name !== "" && !HIDDEN.test(name) && looksLikeFile(name) ? name : undefined;
}

/** A way with a slash, or a name with an ending. */
const looksLikeFile = (name: string): boolean =>
  /[\\/]/u.test(name) || /^[^\s]*[^\s.]\.[a-z0-9]{1,12}(?::\d+)*$/iu.test(name);

/** Words that can name a file: they have a slash or an ending. Quotes, brackets and the signs of Markdown end one. */
const WORD = /[^\s<>"'`()[\]{}|*,;]+/gu;
/** The same, and before them a web address, to its first blank or quote. */
const WORD_OR_ADDRESS = /https?:\/\/[^\s<>"'`]+|[^\s<>"'`()[\]{}|*,;]+/giu;

const countOf = (text: string, sign: string): number => text.split(sign).length - 1;

/** A web address that opens, without the end of the sentence. A bracket belongs to it only when it closes one of its own. */
export function webAddress(
  word: string,
): { readonly text: string; readonly href: string } | undefined {
  if (!/^https?:\/\//iu.test(word)) return undefined;
  let end = word.length;
  // Counted once: below zero, more of them are closed than opened.
  const open = {
    ")": countOf(word, "(") - countOf(word, ")"),
    "]": countOf(word, "[") - countOf(word, "]"),
  };
  for (; end > 0; end -= 1) {
    const last = word[end - 1]!;
    if (last === ")" || last === "]") {
      if (open[last] >= 0) break;
      open[last] += 1;
    } else if (!".,;:!?…*_~|}".includes(last)) break;
  }
  const text = word.slice(0, end);
  // Signs that nobody sees turn a name round, and programs disagree about what a backslash ends.
  if (HIDDEN.test(text) || text.includes("\\")) return undefined;
  try {
    const href = sanitizeLinkUrl(text);
    if (!href) return undefined;
    const { username, password } = new URL(href);
    return username === "" && password === "" ? { text, href } : undefined;
  } catch {
    return undefined;
  }
}

/** Without the signs that end a sentence. Counted from the end: a pattern for it takes seconds for a line of 40,000 dots. */
function withoutEndSigns(word: string): string {
  let end = word.length;
  while (end > 0 && ".:!?…".includes(word[end - 1]!)) end -= 1;
  return word.slice(0, end);
}

function fileAmongWords(
  word: string,
  find: FindFile,
): { readonly text: string; readonly href: string } | undefined {
  const text = withoutEndSigns(word);
  if (!looksLikeFile(text) || text.includes("://") || HIDDEN.test(text)) return undefined;
  const href = find(text)?.href;
  return href === undefined ? undefined : { text, href };
}

/** The parts of a line, each file and each web address among them with its address. The words stay as they are. */
export function withFiles(
  text: string,
  find: FindFile | undefined,
): readonly { readonly text: string; readonly href?: string }[] {
  if (find === undefined) return [{ text }];
  const parts: { readonly text: string; readonly href?: string }[] = [];
  let from = 0;
  for (const match of text.matchAll(WORD_OR_ADDRESS)) {
    const link = webAddress(match[0]) ?? fileAmongWords(match[0], find);
    if (link === undefined) continue;
    if (match.index > from) parts.push({ text: text.slice(from, match.index) });
    parts.push(link);
    from = match.index + link.text.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

/** The address for a file that is there: its own when it only shows itself, else the one of its folder. */
export function addressOfFile(
  file: string,
  places: FilePlaces = chatPlaces ?? {},
): string | undefined {
  return lookAt(file, places)?.href;
}

/** A file of a chat that is there now. */
export interface FileOfChat {
  /** As the chat names it. */
  readonly name: string;
  readonly path: string;
  /** It opens with the program of the computer. Everything else is only shown in its folder. */
  readonly showsItself: boolean;
  /** A page, a picture, a table, a document or a recording in a folder of the chat: a person wants to see it, not its text. */
  readonly isToLookAt?: boolean;
  /** What Omega did with it: "new", "changed, +12 −3", "only read". */
  readonly word?: string;
  /** The lines that Omega changed in it, as far as they are kept. Missing for a file that Omega did not change. */
  readonly lines?: () => FileLines | undefined;
}

/** The changed lines of one file. */
export interface FileLines {
  /** As `git diff` writes them. */
  readonly diff: string;
  /** The numbers in it are those of the file as it is now. */
  readonly hasNumbers: boolean;
  /** Why they are not, or why there are no lines, in a sentence. */
  readonly why?: string;
  readonly added: number;
  readonly removed: number;
}

export interface FilesOfChat {
  readonly files: readonly FileOfChat[];
  /** Omega stopped looking: there can be more. */
  readonly isCut: boolean;
}

/** A list is for a person: so many files, so many names and so much time for finding them. */
const FILES_OF_A_CHAT = 100;
const NAMES_OF_A_CHAT = 1_000;
const LOOKING_MS = 400;
/** Of a longer answer the beginning is read. */
const READ_OF_AN_ANSWER = 50_000;

/** The files that the rows and answers of a chat name and that are there, the newest first. */
export function filesOfChat(
  messages: readonly {
    readonly role: string;
    readonly text: string;
    readonly files?: readonly { readonly name: string; readonly path: string }[];
  }[],
  places: FilePlaces | undefined = chatPlaces,
): FilesOfChat {
  if (places === undefined) return { files: [], isCut: false };
  const found = new Map<string, FileOfChat>();
  const asked = new Set<string>();
  const until = performance.now() + LOOKING_MS;
  const isEnough = (): boolean =>
    found.size >= FILES_OF_A_CHAT || asked.size >= NAMES_OF_A_CHAT || performance.now() > until;
  let isCut = false;
  for (let at = messages.length - 1; at >= 0 && !isCut; at -= 1) {
    const message = messages[at]!;
    const isOwn = message.files !== undefined;
    if (!isOwn && message.role !== "assistant") continue;
    if (isEnough()) isCut = true;
    const named = isCut
      ? []
      : isOwn
        ? [...message.files].reverse()
        : namesIn(message.text.slice(0, READ_OF_AN_ANSWER)).map((name) => ({ name, path: name }));
    for (const { name, path: file } of named) {
      if (isEnough()) isCut = true;
      if (isCut) break;
      if (asked.has(file)) continue;
      asked.add(file);
      const look = lookAt(file, places, isOwn);
      if (look === undefined || look.isFolder || found.has(look.real)) continue;
      found.set(look.real, {
        name: name.replace(LINE, ""),
        path: look.real,
        showsItself: look.showsItself,
        isToLookAt: look.isToLookAt,
      });
    }
  }
  return { files: [...found.values()], isCut };
}

/** The file as it is now: it can be gone, or another one, since the list was made. */
export function fileNow(
  file: FileOfChat,
  places: FilePlaces | undefined = chatPlaces,
): FileOfChat | undefined {
  const look = places && lookAt(file.path, places, true);
  return look === undefined || look.isFolder
    ? undefined
    : { ...file, path: look.real, showsItself: look.showsItself, isToLookAt: look.isToLookAt };
}

/** The folder of the chat that a file lies in, and its name below it. `file` is a real path. */
export function placeInFolder(
  file: string,
  places: FilePlaces | undefined = chatPlaces,
): { readonly root: string; readonly name: string } | undefined {
  for (const root of (places?.folders?.() ?? []).flatMap(bothNames)) {
    const name = wayFrom(root, file);
    if (name !== undefined && name !== "") return { root, name };
  }
  return undefined;
}

/** The names of files in an answer: behind its links, as code, and among its words. */
function namesIn(text: string): readonly string[] {
  const links = [...text.matchAll(/\]\(([^)\n]{1,1000})\)/gu)].map(([, at]) => fileOfAddress(at!));
  const code = [...text.matchAll(/`([^`\n]{1,1000})`/gu)].map(([, name]) => name!);
  const words = [...text.matchAll(WORD)].map(([word]) => withoutEndSigns(word));
  // A name with blanks in it stands as code or behind a link.
  return [
    ...links.filter((name) => name !== undefined),
    ...code.filter((name) => /[\/.]/u.test(name)),
    ...words.filter(looksLikeFile),
  ].filter((name) => !name.includes("://"));
}

export interface FilePlaces {
  /** The folders of the chat: the open one first, then those of its helpers. */
  readonly folders?: () => readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
}

/** Where the chat of this process looks; without it no file is looked up. */
let chatPlaces: FilePlaces | undefined;
export function lookForFilesIn(places: FilePlaces | undefined): void {
  chatPlaces = places;
  looks = undefined;
}

/** So many names of one answer are looked up, and so many in one second for the whole chat: an old chat is drawn at once. */
const NAMES_OF_AN_ANSWER = 50;
const LOOKS_IN_A_SECOND = 200;
/** After a look that took this long none follows for a while: a slow disk does not hold the screen. */
const SLOW_LOOK_MS = 200;
const REST_MS = 30_000;
let looks: { second: number; count: number; restUntil: number } | undefined;

/** Looks up the names of one answer. Undefined where no chat has said its folders. */
export function fileFinder(places: FilePlaces | undefined = chatPlaces): FindFile | undefined {
  if (places === undefined) return undefined;
  const known = new Map<string, FileLink | undefined>();
  return (name) => {
    if (known.has(name)) return known.get(name);
    if (known.size >= NAMES_OF_AN_ANSWER) return undefined;
    const now = performance.now();
    const second = Math.floor(now / 1_000);
    if (looks?.second !== second) looks = { second, count: 0, restUntil: looks?.restUntil ?? 0 };
    if (looks.count >= LOOKS_IN_A_SECOND || now < looks.restUntil) return undefined;
    looks.count += 1;
    const look = lookAt(name, places);
    const link = look && {
      full: look.full,
      ...(look.href === undefined ? {} : { href: look.href }),
    };
    if (performance.now() - now > SLOW_LOOK_MS) looks.restUntil = now + REST_MS;
    known.set(name, link);
    return link;
  };
}

/** `isOwn`: the path is one that Omega itself wrote to, and not a word of the model. */
function lookAt(name: string, places: FilePlaces, isOwn = false): Look | undefined {
  const platform = places.platform ?? process.platform;
  if (HIDDEN.test(name)) return undefined;
  // Asking about a name can already sign in at another computer there (other-computer.ts), and a name has more forms.
  if (platform === "win32" && !(isOwn && DRIVE.test(name))) return undefined;
  const home = places.home ?? homedir();
  const folders = places.folders?.() ?? [];
  const where: Where = {
    folders: folders.flatMap(bothNames),
    home: bothNames(home),
    temporary: [...bothNames(tmpdir()), ...bothNames("/tmp")],
  };
  const plain = name.replace(LINE, "");
  if (/^~(?![\\/])/u.test(plain) || plain.startsWith("//")) return undefined; // another person's home, another computer
  const ways = plain.startsWith("~/")
    ? [path.join(home, plain.slice(2))]
    : path.isAbsolute(plain)
      ? [path.normalize(plain)]
      : folders.map((folder) => path.resolve(folder, plain));
  for (const way of ways) {
    if (!mayLook(way, where)) continue;
    try {
      // A link on the way that leads to another computer is read there and not followed.
      if (placeElsewhere(way, folders) !== undefined) continue;
      const real = realpathSync(way);
      if (!mayLook(real, where) || HIDDEN.test(real)) continue;
      const found = statSync(real);
      if (!found.isFile() && !found.isDirectory()) continue;
      // A system can run a plain document that is marked as a program: then its folder opens.
      const isPlain = found.isFile() && (found.mode & 0o111) === 0;
      const opens = whatOpens(real, isPlain, found.isDirectory(), where);
      const href = opens === undefined ? undefined : pathToFileURL(opens).href;
      const showsItself = opens === real && !found.isDirectory();
      const isLink =
        href?.startsWith("file:///") === true &&
        href.length <= 2_048 &&
        opensAddresses(places.env ?? process.env);
      return {
        full: LINE.exec(name) === null ? way : `${way}${name.slice(plain.length)}`,
        ...(isLink ? { href } : {}),
        real,
        isFolder: found.isDirectory(),
        showsItself,
        isToLookAt: showsItself && LOOKED_AT.has(endingOf(real)) && isIn(where.folders, real),
      };
    } catch {
      // It is not there, or nobody may look.
    }
  }
  return undefined;
}

interface Where {
  readonly folders: readonly string[];
  readonly home: readonly string[];
  readonly temporary: readonly string[];
}

/** A folder as it is named and as it is: `/tmp` is a link on a Mac. */
function bothNames(folder: string): readonly string[] {
  try {
    const real = realpathSync(folder);
    return real === folder ? [folder] : [folder, real];
  } catch {
    return [folder];
  }
}

function wayFrom(folder: string, file: string): string | undefined {
  const way = path.relative(folder, file);
  return way === ".." || way.startsWith(`..${path.sep}`) || path.isAbsolute(way) ? undefined : way;
}
const isIn = (folders: readonly string[], file: string): boolean =>
  folders.some((folder) => wayFrom(folder, file) !== undefined);

/** Said of the name first, before anybody looks, and of the real path once more. */
function mayLook(file: string, { folders, home, temporary }: Where): boolean {
  // A chat that is open in the home itself, or above it, does not open its hidden folders.
  if (
    isIn(
      folders.filter((folder) => !isIn([folder], home[0]!)),
      file,
    )
  )
    return true;
  const inHome = home.map((folder) => wayFrom(folder, file)).find((way) => way !== undefined);
  if (inHome !== undefined) return !inHome.split(path.sep).some((part) => part.startsWith("."));
  return isIn(temporary, file) || isIn(folders, file);
}

const endings = (names: string): ReadonlySet<string> => new Set(names.split(" "));
const endingOf = (file: string): string => path.extname(file).slice(1).toLowerCase();
/** What a click only shows, on every system. No script language, nothing that can carry a program, no archive, mail or playlist. */
const SHOWS_ITSELF = endings(
  "txt md markdown pdf docx xlsx pptx odt ods odp csv tsv json jsonl log " +
    "png jpg jpeg gif webp bmp tif tiff heic mp3 wav m4a ogg flac mp4 mov webm mkv " +
    "ts tsx go rs c h cc cpp hpp java kt swift css scss yaml yml toml sql diff patch",
);
/** A page runs in the browser and can send out what stands in it: by itself only out of a folder of the chat, where people build pages. */
const PAGES = endings("html htm svg");
/** Of both, what a person looks at. The others are read as text. */
const LOOKED_AT = endings(
  "html htm svg pdf docx xlsx pptx odt ods odp csv tsv " +
    "png jpg jpeg gif webp bmp tif tiff heic mp3 wav m4a ogg flac mp4 mov webm mkv",
);
export const isPage = (file: string): boolean => /^html?$/u.test(endingOf(file));
/** Pages from the web that Omega kept. */
const KEPT_PAGES = `${path.sep}.omega-artifacts${path.sep}`;

function whatOpens(
  real: string,
  isPlain: boolean,
  isFolder: boolean,
  where: Where,
): string | undefined {
  const ending = endingOf(real);
  if (isPlain && SHOWS_ITSELF.has(ending)) return real;
  if (isPlain && PAGES.has(ending) && isIn(where.folders, real) && !real.includes(KEPT_PAGES))
    return real;
  // A folder with an ending can be a program, such as `Notes.app`, and one with `Contents` in it as well: then the one around it.
  let folder = isFolder ? real : path.dirname(real);
  while (path.extname(folder) !== "" || existsSync(path.join(folder, "Contents"))) {
    if (folder === path.dirname(folder)) return undefined;
    folder = path.dirname(folder);
  }
  return mayLook(folder, where) ? folder : undefined;
}

/**
 * How a link is opened in this terminal, by its own settings from the start; undefined where that is not known. It names the
 * folder, too: that is what opens for a script such as `cart.js`.
 */
export function howToOpen(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!opensAddresses(env)) return undefined;
  const program = env["TERM_PROGRAM"] ?? "";
  if (program === "WezTerm" || env["TERM"] === "xterm-kitty")
    return "A click opens a file, or its folder.";
  if (program === "iTerm.app" || (platform === "darwin" && ["ghostty", "vscode"].includes(program)))
    return "Cmd and click opens a file, or its folder.";
  const isKnown =
    ["ghostty", "vscode"].includes(program) || "VTE_VERSION" in env || "KONSOLE_VERSION" in env;
  return isKnown ? "Ctrl and click opens a file, or its folder." : undefined;
}

/** Whether the terminal is known to open `file:` addresses, and stands on this computer. */
export function opensAddresses(env: NodeJS.ProcessEnv): boolean {
  const has = (name: string): boolean => (env[name] ?? "") !== "";
  if (["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "TMUX", "STY", "WSL_DISTRO_NAME"].some(has))
    return false;
  const term = env["TERM"] ?? "";
  return (
    ["iTerm.app", "WezTerm", "ghostty", "vscode", "rio"].includes(env["TERM_PROGRAM"] ?? "") ||
    /^(?:xterm-kitty|xterm-ghostty|alacritty|foot)/u.test(term) ||
    Number(env["VTE_VERSION"] ?? 0) >= 5_000 ||
    Number(env["KONSOLE_VERSION"] ?? 0) >= 201_200
  );
}
