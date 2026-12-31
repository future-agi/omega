/**
 * A click on the name of a file opens it in the person's own editor, at its line, and never runs it.
 *
 * An editor of this list has an address of its own, `cursor://file/shop/cart.js:12`, and does nothing else with a file than show its text. So
 * a script gets a link only to an editor that is known: what the computer does with `run.sh` or `main.py` by itself can be to run it. A word
 * from a setting only chooses a line of this list, it never becomes a part of an address, and the path is one that answer-files.ts has just
 * looked up. Any program can register such a scheme on a computer: it gets the path, never the text of the file.
 *
 * The editor is the one that the person chose (`/editor`), else the one in OMEGA_EDITOR, else the one whose terminal this is, else the
 * one in VISUAL or EDITOR, all of the environment that Omega was started with. It is never guessed from what is installed, and nothing of a
 * folder names one. What is installed only fills the question that asks for it.
 */
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { connectHomeDir } from "../../connect/store.js";
import { ownField } from "../../own-fields.js";
import { isFolderTrusted, pathOutside, pathOutsideProject } from "../../own-programs.js";
import { splitEditorCommand } from "../input-source.js";

type Env = Readonly<Record<string, string | undefined>>;

export interface Editor {
  readonly id: string;
  readonly name: string;
  /** The names of its program in EDITOR and its like. */
  readonly commands: readonly string[];
  /** A part of the way to its own files, where it says in the terminal's environment which editor it is. */
  readonly place: RegExp;
  /** Its folder among the programs of a Mac, and the program in there that takes a file and a line. */
  readonly app: string;
  readonly inApp: string;
}

/** The scheme of each is its `id`. */
export const EDITORS: readonly Editor[] = [
  {
    id: "vscode",
    name: "VS Code",
    commands: ["code"],
    place: /\/(?:visual studio code\.app|code|vscode)\//iu,
    app: "Visual Studio Code.app",
    inApp: "Contents/Resources/app/bin/code",
  },
  {
    id: "cursor",
    name: "Cursor",
    commands: ["cursor"],
    place: /\/cursor(?:\.app)?\//iu,
    app: "Cursor.app",
    inApp: "Contents/Resources/app/bin/cursor",
  },
  {
    id: "windsurf",
    name: "Windsurf",
    commands: ["windsurf"],
    place: /\/windsurf(?:\.app)?\//iu,
    app: "Windsurf.app",
    inApp: "Contents/Resources/app/bin/windsurf",
  },
  {
    id: "zed",
    name: "Zed",
    commands: ["zed", "zeditor"],
    place: /\/zed(?:\.app)?\//iu,
    app: "Zed.app",
    inApp: "Contents/MacOS/cli",
  },
  {
    id: "vscode-insiders",
    name: "VS Code Insiders",
    commands: ["code-insiders"],
    place: /\/(?:visual studio code - insiders\.app|code-insiders)\//iu,
    app: "Visual Studio Code - Insiders.app",
    inApp: "Contents/Resources/app/bin/code",
  },
  {
    id: "vscodium",
    name: "VSCodium",
    commands: ["codium", "vscodium"],
    place: /\/(?:vscodium(?:\.app)?|codium)\//iu,
    app: "VSCodium.app",
    inApp: "Contents/Resources/app/bin/codium",
  },
];

/** An editor that needs the window that Omega stands in. No link leads to one: Omega itself has to make room for it. */
export interface WindowEditor {
  readonly id: string;
  readonly name: string;
  readonly commands: readonly string[];
  /** Its words for a file and a line. Not one form for all: nano takes `cart.js:4` for the name of a new file. */
  readonly takes: (file: string, line: string) => readonly string[];
  /** The keys that lead back to Omega: nothing in such an editor says them. */
  readonly back: string;
}
const plusLine = (file: string, line: string): readonly string[] =>
  line === "" ? [file] : [`+${line}`, file];
const COLON_Q = ":q and Enter comes back";
/** In this order they are offered: first the one that says its own keys. */
export const WINDOW_EDITORS: readonly WindowEditor[] = [
  { id: "nano", name: "nano", commands: ["nano"], takes: plusLine, back: "Ctrl+X comes back" },
  { id: "nvim", name: "Neovim", commands: ["nvim"], takes: plusLine, back: COLON_Q },
  { id: "vim", name: "vim", commands: ["vim", "vi"], takes: plusLine, back: COLON_Q },
  {
    id: "helix",
    name: "Helix",
    commands: ["hx", "helix"],
    takes: (file, line) => [line === "" ? file : `${file}:${line}`],
    back: COLON_Q,
  },
];
export const isWindowEditor = (editor: Editor | WindowEditor): editor is WindowEditor =>
  "takes" in editor;
/** The name of a choice, `undefined` for none of them. */
export const editorChosen = (id: string | undefined): Editor | WindowEditor | undefined =>
  EDITORS.find((editor) => editor.id === id) ?? WINDOW_EDITORS.find((editor) => editor.id === id);

/** Chosen by a person who wants none of these: a file opens as the computer opens it, and a script shows its folder. */
export const NO_EDITOR = "none";
/** Chosen by a person who wants to read a file on Omega's own page, whatever editors are here. */
export const READ_HERE = "here";
/** Said after that choice when no file waited for it: the longest form that has room. */
export const READ_HERE_CHOSEN: readonly [string, string, string] = [
  "Files open here now, to be read. /editor changes it",
  "Files open here now, to be read",
  "Read here",
];
export const isEditorChoice = (id: string): boolean =>
  id === NO_EDITOR || id === READ_HERE || editorChosen(id) !== undefined;
/** What a click is told of the choice: to read here is to want no editor, also not the one that the environment names. */
export const editorForClicks = (choice: string | undefined): string | undefined =>
  choice === READ_HERE ? NO_EDITOR : choice;

/**
 * The choice as the full screen keeps it (preferences.ts), for the line chat, which needs nothing else of that file. It is read when the first
 * file is named, and once.
 */
export function editorChosenIn(env: NodeJS.ProcessEnv): () => string | undefined {
  let read: { readonly id: string | undefined } | undefined;
  return () => {
    read ??= { id: savedChoice(path.join(connectHomeDir(env), "tui-preferences.json")) };
    return read.id;
  };
}

function savedChoice(file: string): string | undefined {
  try {
    const id = ownField(JSON.parse(readFileSync(file, "utf8")), "editor");
    return typeof id === "string" && isEditorChoice(id) ? id : undefined;
  } catch {
    return undefined; // nothing was ever chosen
  }
}

export interface KnownEditor {
  readonly editor: Editor;
  readonly by: "choice" | "environment" | "terminal";
}

/** The editor behind a link of the terminal. One that needs this window is none: no address leads to it. */
export function editorOf(env: Env, choice?: string): KnownEditor | undefined {
  if (choice === NO_EDITOR || choice === READ_HERE) return undefined;
  if (WINDOW_EDITORS.some(({ id }) => id === choice)) return undefined;
  const chosen = EDITORS.find(({ id }) => id === choice);
  if (chosen !== undefined) return { editor: chosen, by: "choice" };
  const wanted = editorNamed(env["OMEGA_EDITOR"]);
  if (wanted !== undefined) return { editor: wanted, by: "environment" };
  const own = editorOfTerminal(env);
  if (own !== undefined) return { editor: own, by: "terminal" };
  // Who has set VISUAL to vim wants vim, whatever EDITOR says.
  const usual = editorNamed([env["VISUAL"], env["EDITOR"]].find((value) => value?.trim()));
  return usual === undefined ? undefined : { editor: usual, by: "environment" };
}

/** The same for a file that Omega opens itself: here one in this window counts, too. */
export function editorToOpen(env: Env, choice?: string): Editor | WindowEditor | undefined {
  if (choice === NO_EDITOR || choice === READ_HERE) return undefined;
  const any = (value: string | undefined): Editor | WindowEditor | undefined =>
    editorNamed(value) ?? windowEditorNamed(value);
  return (
    editorChosen(choice) ??
    any(env["OMEGA_EDITOR"]) ??
    editorOfTerminal(env) ??
    any([env["VISUAL"], env["EDITOR"]].find((value) => value?.trim()))
  );
}

/** Whether the person has set any editor for all their programs, also one that Omega has no address for. */
export const namesAnEditor = (env: Env): boolean =>
  ["OMEGA_EDITOR", "VISUAL", "EDITOR"].some((name) => (env[name] ?? "").trim() !== "");

function windowEditorNamed(value: string | undefined): WindowEditor | undefined {
  const command = value?.trim() ? splitEditorCommand(value)[0] : undefined;
  if (command === undefined) return undefined;
  const program = path.basename(command).toLowerCase();
  return WINDOW_EDITORS.find(({ commands }) => commands.includes(program));
}

/** A program that is opened here is seen by the person: a screen, and not one behind SSH or in a box inside Windows. */
export function hasScreen(env: Env, platform: NodeJS.Platform = process.platform): boolean {
  const has = (name: string): boolean => (env[name] ?? "") !== "";
  if (["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "WSL_DISTRO_NAME"].some(has)) return false;
  return platform === "darwin" || platform === "win32" || has("DISPLAY") || has("WAYLAND_DISPLAY");
}

/** What is on this computer. Tests bring their own. */
export interface Computer {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  /** A file that can be started, or a folder. */
  readonly has: (file: string) => boolean;
  /** Where a file really lies, behind every link. */
  readonly real?: (file: string) => string;
}
const isThere = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile() || file.endsWith(".app");
  } catch {
    return false;
  }
};
const realOf = (file: string): string => {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
};
const thisComputer = (): Computer => ({
  platform: process.platform,
  home: homedir(),
  has: isThere,
  real: realOf,
});

/** These names on the person's PATH. The folders of the open project on it do not count, trusted or not: it cannot bring its own `code`. */
function onPath(names: readonly string[], env: Env, { has }: Computer): readonly string[] {
  const folders = pathOutside([process.cwd()], env["PATH"] ?? "").split(path.delimiter);
  return names
    .flatMap((name) => folders.flatMap((folder) => (folder === "" ? [] : path.join(folder, name))))
    .filter(has);
}

/**
 * The environment of an editor that Omega starts. `EDITOR=code` is looked for by its name, and what starts an editor is often a script that looks
 * for its own helpers. In a folder that the person trusts all of it stays as it is.
 */
export function editorsEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  try {
    if (process.platform === "win32" || isFolderTrusted()) return env;
    const PATH = pathOutsideProject(env, process.cwd());
    return PATH === undefined ? env : { ...env, PATH };
  } catch {
    return env; // the folder of this process is gone
  }
}

/** Folders in which a system keeps a program under its own name. Another folder can have any name: `~/code/bin/cursor` is Cursor. */
const INSTALLED = /\.app\/|^\/(?:usr\/(?:share|lib)|opt|snap)\//iu;
/** Whose program this is. Cursor puts itself on the PATH as `code`, too, when a person wants that: so the place counts first, then the name. */
const whoseProgram = (file: string, { real = String }: Computer): Editor | undefined =>
  editorAt(real(file), INSTALLED) ??
  EDITORS.find(({ commands }) => commands.includes(path.basename(file)));

/** The program of an editor on this computer, by its whole path. */
export function programOf(
  editor: Editor | WindowEditor,
  env: Env,
  computer: Computer = thisComputer(),
): string | undefined {
  if (computer.platform === "win32") return undefined;
  if (isWindowEditor(editor)) return onPath(editor.commands, env, computer)[0];
  const inApp =
    computer.platform !== "darwin"
      ? undefined
      : appsOf(editor, computer)
          .map((app) => `${app}/${editor.inApp}`)
          .find(computer.has);
  const names = new Set([...editor.commands, ...EDITORS.flatMap(({ commands }) => commands)]);
  return (
    inApp ??
    onPath([...names], env, computer).find((file) => whoseProgram(file, computer)?.id === editor.id)
  );
}
const appsOf = (editor: Editor, { home }: Computer): readonly string[] =>
  ["/Applications", `${home}/Applications`].map((folder) => `${folder}/${editor.app}`);

/** More of them would be a list to read. */
const MOST_OFFERED = 4;

/** The editors that are on this computer, those with a window of their own first. */
export function editorsHere(
  env: Env,
  hasScreen: boolean,
  computer: Computer = thisComputer(),
): readonly (Editor | WindowEditor)[] {
  const isHere = (editor: Editor): boolean =>
    programOf(editor, env, computer) !== undefined ||
    (computer.platform === "darwin" && appsOf(editor, computer).some(computer.has));
  const own = hasScreen && sharesFiles(env) ? EDITORS.filter(isHere) : [];
  const inWindow = WINDOW_EDITORS.filter((one) => programOf(one, env, computer) !== undefined);
  return [...own, ...inWindow].slice(0, MOST_OFFERED);
}

/** What the program of an editor is given for a file and a line. Undefined for a name that it would read as another one. */
export function wordsForProgram(
  editor: Editor,
  file: string,
  line?: number,
): readonly string[] | undefined {
  return !file.startsWith("/") || READ_DIFFERENTLY.test(file)
    ? undefined
    : wordsForAsked(editor, file, line);
}

/** The same for a file that the person has named to be opened, `/links open 3`: every name, and the column, as it has always been handed over. */
export function wordsForAsked(
  editor: Editor,
  file: string,
  line?: number,
  column?: number,
): readonly string[] {
  const at = lineAtEnd(":", line);
  const place = `${file}${at}${at === "" ? "" : lineAtEnd(":", column)}`;
  return editor.id === "zed" ? [place] : ["-g", place];
}

/** `code --wait`, `/usr/local/bin/cursor`. A program inside another editor's folder is that editor's, whatever its own name is. */
function editorNamed(value: string | undefined): Editor | undefined {
  const command = value?.trim() ? splitEditorCommand(value)[0] : undefined;
  if (command === undefined) return undefined;
  const program = path.basename(command).toLowerCase();
  return (
    editorAt(command, /\.app\//iu) ?? EDITORS.find(({ commands }) => commands.includes(program))
  );
}

const editorAt = (file: string | undefined, only = /\//u): Editor | undefined =>
  file === undefined || !only.test(file)
    ? undefined
    : EDITORS.find(({ place }) => place.test(file));

const BUNDLES: Readonly<Record<string, string>> = {
  "com.microsoft.VSCode": "vscode",
  "com.microsoft.VSCodeInsiders": "vscode-insiders",
  "com.vscodium": "vscodium",
  "com.todesktop.230313mzl4w4u92": "cursor",
  "com.exafunction.windsurf": "windsurf",
};

/** The editor whose terminal this is. All that are made from VS Code call themselves `vscode`; one that does not say which it is is not known. */
function editorOfTerminal(env: Env): Editor | undefined {
  if (env["TERM_PROGRAM"] === "zed") return EDITORS.find(({ id }) => id === "zed");
  if (env["TERM_PROGRAM"] !== "vscode") return undefined;
  const bundle = env["__CFBundleIdentifier"] ?? "";
  const said = [
    ...(env["CURSOR_TRACE_ID"] ? ["cursor"] : []),
    ...(Object.hasOwn(BUNDLES, bundle) ? [BUNDLES[bundle]!] : []),
    ...[env["VSCODE_GIT_ASKPASS_MAIN"], env["VSCODE_GIT_ASKPASS_NODE"]].flatMap(
      (file) => editorAt(file)?.id ?? [],
    ),
  ];
  return new Set(said).size === 1 ? EDITORS.find(({ id }) => id === said[0]) : undefined;
}

/** From this version on its terminal opens a file address in the editor itself, at the line; before, it handed it to the computer. */
const OPENS_FILES_ITSELF = 105;
/** The editors that count their versions as VS Code does. */
export const VS_CODES: ReadonlySet<string> = new Set(["vscode", "vscode-insiders", "vscodium"]);
const opensItself = (env: Env): boolean =>
  Number(/^1\.(\d{1,4})\./u.exec(env["TERM_PROGRAM_VERSION"] ?? "")?.[1] ?? 0) >=
  OPENS_FILES_ITSELF;

/**
 * Whether a path of this process is a path on the computer of the person's editor. Not in a container: there the same path is another file
 * outside, or none.
 */
export function sharesFiles(env: Env, exists: (file: string) => boolean = existsSync): boolean {
  const isRemote = ["REMOTE_CONTAINERS", "CODESPACES", "VSCODE_IPC_HOOK_CLI", "container"].some(
    (name) => (env[name] ?? "") !== "",
  );
  return !isRemote && !["/.dockerenv", "/run/.containerenv"].some((file) => exists(file));
}

const LONGEST_ADDRESS = 2_048;
/** Editors take the end of a path for a line (`a.js:12`), and not all of them read an escaped sign the same way. */
const READ_DIFFERENTLY = /[:%\\]/u;

/** The address of `file` in its editor. `file` is the real, whole path of a plain file. */
export function addressIn(editor: Editor, file: string, line?: number): string | undefined {
  if (!file.startsWith("/") || READ_DIFFERENTLY.test(file)) return undefined;
  const escaped = file.split("/").map(everySign).join("/");
  const address = `${editor.id}://file${escaped}${lineAtEnd(":", line)}`;
  return address.length <= LONGEST_ADDRESS ? address : undefined;
}

/** A part of an address with every sign escaped that could mean something in one. */
export const everySign = (part: string): string =>
  encodeURIComponent(part).replace(
    /[!'()*]/gu,
    (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const lineAtEnd = (sign: ":" | "#", line: number | undefined): string =>
  line !== undefined && Number.isSafeInteger(line) && line > 0 ? `${sign}${line}` : "";

export interface ClickedFile {
  /** The real, whole path of a plain file. */
  readonly path: string;
  readonly line?: number | undefined;
  /** The computer shows it when it is opened. A script is none of these: the computer could run it. */
  readonly opensByItself: boolean;
}

/**
 * What a click on a file opens in this terminal: its text in the editor that is known. Undefined where none is.
 *
 * A script gets the editor's own address and never a plain one, in no terminal. The names in the environment do not prove whose terminal this
 * is: kitty that was started out of the terminal of VS Code says `vscode` as well, and hands a plain address to the computer.
 */
export function clickAddress(
  { path: file, line, opensByItself }: ClickedFile,
  env: Env,
  choice?: string,
): string | undefined {
  const known = editorOf(env, choice);
  if (known === undefined || !sharesFiles(env)) return undefined;
  const isOwnTerminal =
    editorOfTerminal(env)?.id === known.editor.id && OWN_TERM.has(env["TERM"] ?? "");
  if (!opensByItself || !isOwnTerminal || READ_DIFFERENTLY.test(file))
    return addressIn(known.editor, file, line);
  // In the editor's own terminal nobody has to ask, and the window is the right one.
  const own = pathToFileURL(file).href;
  if (known.editor.id === "zed") return `${own}${lineAtEnd(":", line)}`;
  return VS_CODES.has(known.editor.id) && opensItself(env)
    ? `${own}${lineAtEnd("#", line)}`
    : addressIn(known.editor, file, line);
}
/** What the terminals of these editors call themselves. Another one that says the same loses no more than the line. */
const OWN_TERM = new Set(["", "xterm-256color"]);

/**
 * The line behind the address of a file that opens by itself. iTerm2 opens it with the program of the person's own setting, at the line where
 * that is an editor. No other terminal: Ghostty refuses such an address.
 */
export const withLineForITerm = (address: string, line: number | undefined, env: Env): string =>
  env["TERM_PROGRAM"] === "iTerm.app" ? `${address}${lineAtEnd("#", line)}` : address;

const names = (all: string): ReadonlySet<string> => new Set(all.split(" "));
/** Source and text, scripts too: an editor shows them. Nothing that is a program or a project by itself. */
const EDITED = names(
  "txt md markdown mdx rst tex json json5 jsonl log ts tsx mts cts js jsx mjs cjs go rs c h cc cpp hpp cs fs java kt kts scala " +
    "swift m mm dart py pyi rb php pl pm lua r ex exs erl hrl clj cljs hs ml mli vue svelte astro css scss sass less yaml yml toml ini cfg conf " +
    "xml sql graphql gql proto tf sh bash zsh fish awk sed gradle cmake mk diff patch lock " +
    "zig nim jl sol prisma mod sum nix hcl tfvars groovy properties adoc ndjson pyx hbs ejs " +
    "example sample template tmpl",
);
/** The same without an ending. */
const EDITED_NAMES = names(
  "makefile dockerfile containerfile gemfile rakefile procfile justfile license readme changelog .gitignore .dockerignore .editorconfig " +
    ".gitattributes .prettierrc .eslintrc .nvmrc",
);
/** A page is there to be looked at. Only who names a line of it wants its text. */
const PAGES = names("html htm svg");

export function isToEdit(file: string, line?: number): boolean {
  const name = path.basename(file).toLowerCase();
  const ending = path.extname(name).slice(1);
  if (ending === "") return EDITED_NAMES.has(name);
  return EDITED.has(ending) || (line !== undefined && PAGES.has(ending));
}
