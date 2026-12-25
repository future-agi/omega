/** How the words of a command name the folders it goes through, and which places in them it opens. */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isSurelyLike, isUncertain, mayBeLike } from "./name-patterns.js";
import { folderWalk, isInPattern, patternFolder } from "./shell-line-walks.js";

const walkOf = (line: string, handsOn = false, inCmd = false) =>
  folderWalk(line.split(" "), handsOn, inCmd);
const folders = (line: string, handsOn = false) =>
  walkOf(line, handsOn)?.folders.map(({ name, from }) =>
    from === undefined ? name : `${from}>${name}`,
  );
/** `at` ends with `/` for a folder; a link has a `@` before it or before its name. */
const opens = (line: string, at: string, handsOn = false, inCmd = false) => {
  const walk = walkOf(line, handsOn, inCmd);
  const place = {
    folder: walk?.folders[0]?.name ?? "",
    below: at.replace("@", "").replace(/\/$/, ""),
    isLink: at.includes("@"),
    isFolder: at.endsWith("/"),
  };
  return walk !== undefined && walk.rule?.opens(place) !== false;
};

describe("the folders of a command", () => {
  it.each([
    ["grep -R text", ["."]],
    ["grep -Re text a b", ["a", "b"]],
    ["grep -R -- -e a", ["a"]],
    ["grep --dereference-rec text a", ["a"]],
    ["cp -rL a b to", ["a", "b"]],
    ["cp -RL -t to a", ["a"]],
    ["tar chf o.tar a", ["a"]],
    ["tar -chf o.tar -C x a -C y b", ["x>a", `${path.join("x", "y")}>b`]],
    ["find -L a b -exec cat {} +", ["a", "b"]],
    ["fd x a -x cat", ["a"]],
    ["zip -r o.zip a", ["a"]],
    ["my-tool --dir=a b", ["a", "b"]],
    ["npx my-tool a", ["a"]],
    ["python3 -m pytest a", ["a"]],
    ["python3 tool.py a", ["tool.py", "a"]],
    ["cp -rP --dereference a to", ["a"]],
    ["cp -r --no-dereference --dereference a to", ["a"]],
    ["diff -rN --from-file=a b", ["b", "a"]],
    ["tar -chf - -C x -C /y a", ["/y>a"]],
    ["tar -chf - -T list", ["."]],
  ])("are read as the program reads its words: %s", (line, expected) => {
    expect(folders(line)).toEqual(expected);
  });
  it.each([
    "grep -r text a",
    "cp -RP a to",
    "cp -rLP a to",
    "cp -r --dereference --no-dereference a to",
    "find a -exec wc -l {} +",
    "ls a",
    "tar -cf o.tar a",
    "find a",
    "find a -exec ls -l {} +",
    "ls -LR a",
    "rsync -a a to",
    "rsync -aL host:a to",
    "git status a",
    "zip -ry o.zip a",
  ])("are none for a program that follows no link or opens nothing: %s", (line) => {
    if (process.platform !== "win32" || !line.startsWith("cp "))
      expect(folders(line)).toBeUndefined();
  });
  it("are the ones whose names another program opens", () => {
    expect(folders("ls a", true)).toEqual(["a"]);
    expect(folders("git ls-files a", true)).toEqual(["a"]);
    expect(folders("find a -type f", true)).toEqual(["a"]);
    expect(opens("find a -type f", "@b", true)).toBe(false);
    expect(opens("ls a", "@b", true)).toBe(true);
    expect(opens("ls a", "b/@c", true)).toBe(false);
  });
  it("are also those that `xargs` and `find` give", () => {
    expect(folderWalk(["cp", "-rL", "{}", "to"], false, false, true)?.folders).toEqual([
      { name: ".", isGuess: true },
    ]);
  });
});

describe("the places that a command opens", () => {
  it.each([
    ["grep -R x . --exclude=b", "@a/b", false],
    ["grep -R x . --exclude=a", "@a/b", true],
    ["grep -R x . --exclude=b", "@b/", true],
    ["grep -R x . --exclude=b --include=b", "@b", true],
    ["grep -R x . --include=*.ts", "@b", false],
    ["grep -R x . --include=*.ts", "@b/", true],
    ["grep -R x . --exclude=*.js --include=*.ts", "@b", true],
    ["grep -R x . --include=[b]", "@b", true],
    ["grep -R x . --exclude=[b]", "@b", true],
    ["grep -R x . --exclude-dir=a", "a/", false],
    ["grep -R x . --exclude-dir=a", "@a", true],
    ["rg -L x -g !a", "a/", false],
    ["rg -L x -g !**/a/**", "@a/", false],
    ["rg -L x -g !b -g b", "@b", true],
    ["rg -L x -g !a/*", "a/", false],
    ["rg -L x b -g !a/*", "a/", true],
    ["rg -L x a -g !a/**", "@b", false],
    ["rg -L x -g !a/b", "a/@b", true],
    ["rg -L x -g *.ts", "@b", false],
    ["rg -L x", "@.b", false],
    ["rg -L --hidden x", "@.b", true],
    ["tar -chf o.tar --exclude=./a .", "@a", false],
    ["tar -chf o.tar --exclude=./a .", "b/@a", true],
    ["tar -chf o.tar --exclude=b/a* .", "c/b/@ab", false],
    ["tar -chf o.tar . --exclude=a", "@a", true],
    ["zip -r o.zip . -x a", "@a", false],
    ["zip -r o.zip . -x a", "b/@a", true],
    ["zip -r -x a @ o.zip .", "@a", false],
    ["zip -r -x a @ o.zip .", "@b", true],
    ["zip -r o.zip . -x b -i a", "@a", true],
    ["zip -r o.zip . -x b/*", "b/", false],
    ["rsync -aL --exclude=a . to", "a/", false],
    ["rsync -aL --include=a --exclude=a . to", "@a", true],
    ["rsync -aL --exclude=a --exclude=! . to", "@a", true],
    ["npx eslint .", "@.b", false],
    ["python3 -m pytest .", "@.b", false],
    ["npx eslint .", "@b", true],
    ["diff -r -x a . to", "@a", false],
  ])("%s: %s %s", (line, at, expected) => {
    expect(opens(line, at)).toBe(expected);
  });
  it.each([
    ["find . -name b -exec cat {} +", "@b", true],
    ["find . -name b -exec cat {} +", "@c", false],
    ["find . -name B* -exec cat {} +", "@b", true],
    ["find . ( -name b -o -name c ) -exec cat {} +", "@b", true],
    ["find . ( -name b -o -name c ) -exec cat {} +", "@d", false],
    ["find . -name b -o -exec cat {} +", "@b", false],
    ["find . -name b -o -exec cat {} +", "@c", true],
    ["find . ! -name b -exec cat {} +", "@b", false],
    ["find . ! -name a -exec cat {} +", "@a/b", true],
    ["find -L . ! -name b -exec cat {} +", "@b/", true],
    ["find . ( -name b -o ! -name b ) -exec cat {} +", "@b", true],
    ["find . ! -path ./a/* -exec cat {} +", "a/", false],
    ["find . ! -path ./a/* -exec cat {} +", "@b/a/c", true],
    ["find . -name a -prune -o -exec cat {} +", "a/", false],
    ["find . -name a -prune -o -exec cat {} +", "@b", true],
    ["find . -depth -name a -prune -o -exec cat {} +", "a/", true],
    ["find . -newer x -name a -prune -o -exec cat {} +", "a/", true],
    ["find . -maxdepth 1 -exec cat {} +", "@a/b", false],
    ["find . -maxdepth 1 -exec cat {} +", "@a", true],
    ["find . -type f -exec cat {} +", "@a", false],
    ["find -L . -type f -exec cat {} +", "@a", true],
    ["find . ! -type f -exec cat {} +", "@a", true],
    ["find . -size +1 -exec cat {} +", "@a", true],
    ["find . -name a , -name b -exec cat {} +", "@b", true],
    ["find . -name b -exec ls {} ; -exec cat {} ;", "@b", true],
    ["find . -name b -exec ls {} ;", "@b", false],
  ])("%s: %s %s", (line, at, expected) => {
    expect(opens(line, at)).toBe(expected);
  });
  it("are read by the rules of Windows in a text for cmd", () => {
    const inCmd = (line: string, at: string) => opens(line, at, true, true);
    expect(inCmd("findstr /s x a\\*.txt", "b/")).toBe(true);
    expect(inCmd("findstr /s x a\\*.txt", "@b.TXTX")).toBe(true); // its short name ends with `.TXT`
    expect(inCmd("findstr /s x a\\*.txt", "@b")).toBe(false);
    expect(inCmd("findstr /si /c:x a\\b.txt", "@b.txt")).toBe(true);
    expect(inCmd("findstr x a\\b.txt", "@b.txt")).toBe(false);
    expect(inCmd("xcopy /s /i a to", "@b/")).toBe(true);
    expect(inCmd("xcopy /i a to", "@b/")).toBe(false);
    expect(inCmd("robocopy a to /e /xj", "@b/")).toBe(false);
    expect(inCmd("type a\\*.txt", "@b.txt")).toBe(true);
    expect(inCmd("type a\\*.txt", "@b/")).toBe(false);
    expect(inCmd("dir /s a", "@b")).toBe(false);
  });
});

describe("a folder with a pattern", () => {
  const isIn = (pattern: string, at: string) =>
    isInPattern(patternFolder(pattern)!.parts, {
      folder: "",
      below: at.replace("@", "").replace(/\/$/, ""),
      isLink: at.includes("@"),
      isFolder: at.endsWith("/"),
    });
  it("is the part before the first sign of the pattern", () => {
    expect(patternFolder("a/b*/c")).toEqual({ folder: "a", parts: ["b*", "c"] });
    expect(patternFolder("*.ts")).toEqual({ folder: ".", parts: ["*.ts"] });
    expect(patternFolder("/a?/b")).toEqual({ folder: "/", parts: ["a?", "b"] });
    expect(patternFolder("a/b")).toBeUndefined();
    expect(patternFolder("a text? of words")).toBeUndefined();
  });
  it.each([
    ["*.ts", "@a.ts", true],
    ["*.ts", "@a.js", false],
    ["b*/c", "b1/", true],
    ["b*/c", "a/", false],
    ["b*/c", "b1/@d", false],
    ["b*/c", "b1/c/x/@y", true],
    ["**/c", "a/b/@c", true],
    ["**/c", "a/b/@d", false],
    ["**", "a/b/@d", true],
    ["**/**/c", "@c", true],
  ])("%s and %s: %s", (pattern, at, expected) => {
    expect(isIn(`x/${pattern}`, at)).toBe(expected);
  });
});

describe("a pattern of names", () => {
  it("is held against a name in bounded time", () => {
    expect(isSurelyLike("a*b?d", "axxbcd")).toBe(true);
    expect(isSurelyLike("a*b", "axxbc")).toBe(false);
    expect(isSurelyLike("*", "")).toBe(true);
    const start = performance.now();
    expect(isSurelyLike("*a".repeat(500), `${"a".repeat(255)}b`)).toBe(false);
    expect(isSurelyLike(`${"*a".repeat(120)}c`, "a".repeat(255))).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
  it("is not certain with signs that programs read differently", () => {
    for (const pattern of ["[a]", "{a,b}", "\\a", ""]) {
      expect(isUncertain(pattern)).toBe(true);
      expect([isSurelyLike(pattern, "a"), mayBeLike(pattern, "x")]).toEqual([false, true]);
    }
    expect(mayBeLike("A*", "ab")).toBe(true);
  });
});
