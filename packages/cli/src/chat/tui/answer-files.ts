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

/** What a look found. `href` is missing where no link can be made: then `full` stands on the screen, for the terminal's own click. */
export interface FileLink {
  readonly full: string;
  readonly href?: string;
}
export type FindFile = (name: string) => FileLink | undefined;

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

/** Without the signs that end a sentence. Counted from the end: a pattern for it takes seconds for a line of 40,000 dots. */
function withoutEndSigns(word: string): string {
  let end = word.length;
  while (end > 0 && ".:!?…".includes(word[end - 1]!)) end -= 1;
  return word.slice(0, end);
}

/** The parts of a line, each file among them with its address. The words stay as they are. */
export function withFiles(
  text: string,
  find: FindFile | undefined,
): readonly { readonly text: string; readonly href?: string }[] {
  if (find === undefined) return [{ text }];
  const parts: { readonly text: string; readonly href?: string }[] = [];
  let from = 0;
  for (const match of text.matchAll(WORD)) {
    const name = withoutEndSigns(match[0]);
    if (!looksLikeFile(name) || name.includes("://") || HIDDEN.test(name)) continue;
    const href = find(name)?.href;
    if (href === undefined) continue;
    if (match.index > from) parts.push({ text: text.slice(from, match.index) });
    parts.push({ text: name, href });
    from = match.index + name.length;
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
    const link = lookAt(name, places);
    if (performance.now() - now > SLOW_LOOK_MS) looks.restUntil = now + REST_MS;
    known.set(name, link);
    return link;
  };
}

function lookAt(name: string, places: FilePlaces): FileLink | undefined {
  const platform = places.platform ?? process.platform;
  // Asking about a name can already sign in at another computer there (other-computer.ts), and a name has more forms.
  if (platform === "win32" || HIDDEN.test(name)) return undefined;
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
      const real = realpathSync(way);
      if (!mayLook(real, where) || HIDDEN.test(real)) continue;
      const found = statSync(real);
      if (!found.isFile() && !found.isDirectory()) continue;
      // A system can run a plain document that is marked as a program: then its folder opens.
      const isPlain = found.isFile() && (found.mode & 0o111) === 0;
      const opens = whatOpens(real, isPlain, found.isDirectory(), where);
      const href = opens === undefined ? undefined : pathToFileURL(opens).href;
      const isLink =
        href?.startsWith("file:///") === true &&
        href.length <= 2_048 &&
        opensAddresses(places.env ?? process.env);
      return {
        full: LINE.exec(name) === null ? way : `${way}${name.slice(plain.length)}`,
        ...(isLink ? { href } : {}),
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
/** What a click only shows, on every system. No script language, nothing that can carry a program, no archive, mail or playlist. */
const SHOWS_ITSELF = endings(
  "txt md markdown pdf docx xlsx pptx odt ods odp csv tsv json jsonl log " +
    "png jpg jpeg gif webp bmp tif tiff heic mp3 wav m4a ogg flac mp4 mov webm mkv " +
    "ts tsx go rs c h cc cpp hpp java kt swift css scss yaml yml toml sql diff patch",
);
/** A page runs in the browser and can send out what stands in it: by itself only out of a folder of the chat, where people build pages. */
const PAGES = endings("html htm svg");
/** Pages from the web that Omega kept. */
const KEPT_PAGES = `${path.sep}.omega-artifacts${path.sep}`;

function whatOpens(
  real: string,
  isPlain: boolean,
  isFolder: boolean,
  where: Where,
): string | undefined {
  const ending = path.extname(real).slice(1).toLowerCase();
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
