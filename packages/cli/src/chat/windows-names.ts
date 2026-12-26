/**
 * What a yes for edits leaves out on Windows, by the name alone. The rules of every system are in yes-kinds.ts. Windows opens some
 * names as another file, starts or reads some files without being told, and looks for a program in the open folder first.
 */
import { lstatSync } from "node:fs";
import path from "node:path";
import { lookupSpelling } from "@omega/core";
import { regExpTest } from "../own-fields.js";
import { pathFolders } from "../own-programs.js";

/** `a.js.` and `a.js ` can be `a.js`, `a.js:x` is a part of it that no list shows, and `nul.txt` is a device. */
const ANOTHER_FILE =
  /[. ]$|[\p{Cc}<>:"|?*]|^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]|conin\$|conout\$)\s*(?:\.|$)/iu;

/** Why the path a tool was given is asked about each time, from its text: nobody looks at the disk before. */
export function objectionToSpelling(text: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  if (regExpTest(/^[\\/]{2}/u, text)) return "the path may lead to another computer or a device";
  const names = text.replace(/^[a-z]:(?=[\\/])/iu, "").split(/[\\/]+/u);
  const odd = names.find((name) => name !== "." && name !== ".." && regExpTest(ANOTHER_FILE, name));
  return odd === undefined ? undefined : `Windows can take "${odd}" for another file`;
}

/** Programs, and files that Windows, its Explorer or PowerShell starts or reads by itself. */
const STARTED =
  /\.(?:exe|com|scr|pif|bat|cmd|ms[cip]|cpl|dll|sys|lnk|url|website|scf|theme|themepack|(?:library|search|searchconnector|settingcontent|appref)-ms|reg|inf|hta|chm|vb[se]|jse|ws[cfh]|sct|(?:exe|dll)\.(?:config|manifest|local))$|^(?:desktop\.ini|(?:.*_)?profile\.ps1)$/iu;
/** Folders where the files start by themselves, wherever they stand. */
const START_FOLDERS =
  /(?:^|\/)(?:[^/]+\.exe\.local|Start Menu|Startup|(?:Windows)?PowerShell\/(?:Modules|Scripts))\//iu;
/** Folders of the home folder, or of a whole drive, that belong to Windows and to installed programs. */
const OF_PROGRAMS =
  /(?:^|\/)(?:AppData|Application Data|Local Settings|scoop)\/|^(?:Windows|Program Files(?: \(x86\))?|ProgramData)\//iu;
const DEFAULT_ENDINGS = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";

/** A variable by its name, however it is written: `Path` and `PATH` are one on Windows, but not in a copy of the environment. */
const variable = (name: string): string | undefined =>
  Object.entries(process.env).find(([key]) => key.toUpperCase() === name)?.[1];

function isFile(file: string): boolean {
  try {
    return lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === false;
  } catch {
    return false;
  }
}

/** Whether typing `word` starts a program from PATH. */
function isProgram(word: string): boolean {
  return pathFolders(variable("PATH")).some(
    (folder) =>
      lookupSpelling(folder) === folder && // never on another computer
      ["", ".com", ".exe", ".cmd", ".bat"].some((ending) =>
        isFile(path.join(folder, word + ending)),
      ),
  );
}

/** Why a change to `place`, a path in the open folder `root` as the disk spells it, is asked about each time. */
export function objectionOnWindows(
  root: string,
  place: string,
  isHome: boolean,
): string | undefined {
  if (process.platform !== "win32") return undefined;
  const names = place.split("/");
  const odd = names.find((name) => regExpTest(ANOTHER_FILE, name) || regExpTest(/~\d/u, name));
  if (odd !== undefined) return `Windows can take "${odd}" for another file`;
  const name = names.at(-1)!;
  if (regExpTest(STARTED, name) || regExpTest(START_FOLDERS, place))
    return `Windows can start ${name} by itself`;
  if (isHome && regExpTest(OF_PROGRAMS, place)) return "installed programs keep their files there";
  // `git.js`: cmd starts it for `git`, before the program itself, in the folder where the command stands. That is the open one, or a
  // package in it.
  const at = path.dirname(path.join(root, place));
  if (names.length > 1 && !isFile(path.join(at, "package.json"))) return undefined;
  const { name: word, ext } = path.parse(name);
  // npm and pnpm take `.JS` out for what they start, so Omega may not find it in its own list; the person's terminal has it.
  const endings = `${DEFAULT_ENDINGS};${variable("PATHEXT") ?? ""}`.toLowerCase().split(";");
  return ext !== "" && endings.includes(ext.toLowerCase()) && isProgram(word)
    ? `Windows can start ${name} in place of ${word}`
    : undefined;
}
