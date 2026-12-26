import { describe, expect, it } from "vitest";
import { classifyHardenedCommandRisk } from "./sandbox-command-risk.js";

const starts = (command: string): boolean =>
  classifyHardenedCommandRisk({ command }).factors.includes("inline_code_execution");

describe("sed with the option -e", () => {
  it("is no other program by the name of a file", () => {
    for (const line of ["sed -n 1,5p a.e", "sed 1d e.js", "sed -n p src/e", "sed -f b.sed e"])
      expect([line, starts(line)]).toEqual([line, false]);
  });

  it.each([
    "sed -e 1,5p a.js",
    "sed -n -e '1,5p' a.js",
    "sed -n -e 10p -e 12p a.js b.js",
    "sed -n -e '/foo/p' a.js",
    "sed -n -e '/one/,/two/p' src/*.js",
    "sed -e 's/a/b/' -e 's/c*/d/g' a.js",
    "sed -E -e 's/a+/b/' a.js",
    "cat a.js | sed -e 5q",
    "cat a.js | sed -e '$d'",
    "cd src && sed -n -e '1,5p' -e '/a/p' a.js && ls -la",
    "git log --oneline | sed -n -e 1,20p | sed -e s/a/b/g",
  ])("only reads: %s", (line) => {
    expect(starts(line)).toBe(false);
  });

  it.each([
    "sed '1e date' a.js",
    "sed 'e date' a.js",
    "sed -e '1e date' a.js",
    "sed -e 'e date' a.js",
    "sed -n -e '1,3e date' a.js",
    "sed -e '/x/e date' a.js",
    "sed -e '1{e date' -e '}' a.js",
    "sed -e 'p;e date' a.js",
    "sed -e e a.js",
    "sed 's/x/date/e' a.js",
    "sed -e 's/x/date/ge' a.js",
    "sed -e p -e 's/x/date/e' a.js",
    'sed -e "$d" a.js',
    "sed -e $d a.js",
    "sed -n -e p $X a.js",
    "sed -e `cat b` a.js",
    "sed -e s/*/b/ a.js",
    "sed -i -e 1d a.js",
    "sed s/one/date/e -e p a.js",
    "sed 1e -e p a.js",
    "sed -n -e 1p *",
    "sed -e p -f b.sed a.js",
    "cat a.js | sed -e 'p\n1~2 e date;p'",
    "cat a.js | sed -e 'p ;e date'",
    "cat a.js | sed '-e' 'p ;e date' -e p",
    "echo -e p; sed '1e date' a.js",
    "sed -e p a.js | sed '1e date'",
    "sed {-e,'p ;e date'} -e p a.js",
  ])("is rated as before: %s", (line) => {
    expect(starts(line)).toBe(true);
  });
});
