/**
 * A line for cmd, the shell of Windows. cmd ends with 1 when it finds no program of that name, and with 1 as well when the program itself ends so.
 * This tells them apart: a hook whose program is missing has looked at nothing.
 */
import { statSync } from "node:fs";
import path from "node:path";

/** What cmd does itself, without a program. */
const OWN_WORDS = new Set(
  "assoc break call cd chdir cls color copy date del dir echo endlocal erase exit for ftype goto if md mkdir mklink move path pause popd prompt pushd rd rem ren rename rmdir set setlocal shift start time title type ver verify vol".split(
    " ",
  ),
);

/** Whether the first program of `line` is nowhere: not in `cwd`, where cmd looks first, and in no folder of PATH. False where the line cannot be told. */
export function hasNoProgram(
  line: string,
  { cwd, env }: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
): boolean {
  const [, quoted, plain] = /^[\s@(]*(?:"([^"]+)"|([^\s"&|<>();,=]+))/u.exec(line) ?? [];
  const program = quoted ?? plain;
  if (program === undefined || /[%!^*?]/u.test(program)) return false;
  // `echo.` and `cd\` are words of cmd as well.
  if (quoted === undefined && OWN_WORDS.has(/^[a-z]+/iu.exec(program)?.[0].toLowerCase() ?? ""))
    return false;
  const endings = [
    "",
    ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ending) => ending !== ""),
  ];
  const folders = /[\\/:]/u.test(program)
    ? [cwd]
    : [cwd, ...(env.PATH ?? "").split(path.delimiter).filter((folder) => folder !== "")];
  return !folders.some((folder) =>
    endings.some((ending) => isFile(path.resolve(cwd, folder, `${program}${ending}`))),
  );
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
