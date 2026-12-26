import { describe, expect, it } from "vitest";
import { reasonIn, saysWhy } from "./failure-reason.js";

const why = (text: string): string | undefined => {
  const at = reasonIn(text);
  return at === undefined ? undefined : text.slice(at).split("\n")[0]!.trim();
};
const lines = (count: number, words = "row"): string =>
  Array.from({ length: count }, (_, index) => `${words} ${index + 1}`).join("\n");

describe("the line that says why a command failed", () => {
  it.each([
    [
      "vite names the reason behind two lines that only say that it failed",
      'vite v7.1.0 building for production...\n✓ 34 modules transformed.\nx Build failed in 120ms\nerror during build:\n[vite]: Rollup failed to resolve import "lodash" from "src/a.ts".\nThis is most likely unintended.',
      '[vite]: Rollup failed to resolve import "lodash" from "src/a.ts".',
    ],
    [
      "a compiler that writes the place in front",
      "# example.com/shop\n./main.go:5:2: undefined: cart\n./main.go:9:2: undefined: sum",
      "./main.go:5:2: undefined: cart",
    ],
    [
      "words about errors are none",
      "Error table: 3 columns\nRows: 12\nError: the table orders is locked",
      "Error: the table orders is locked",
    ],
    [
      "a problem that the program went on from",
      `Error: could not read the cache, going on without it\n${lines(20)}\nfatal: disk quota exceeded`,
      "fatal: disk quota exceeded",
    ],
    [
      "an error that was caught without a word, and the last word of the program",
      `Error: could not read the cache\n${lines(20)}\nfatal: disk quota exceeded`,
      "fatal: disk quota exceeded",
    ],
    [
      "npm repeats that the script failed",
      "src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.\nnpm error Lifecycle script `build` failed with error:\nnpm error code 2\nnpm error path /srv/shop",
      "src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.",
    ],
    [
      "npm names its own reason behind a code",
      "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/nothing-here\nnpm error A complete log of this run can be found in: /srv/log",
      "npm error 404 Not Found - GET https://registry.npmjs.org/nothing-here",
    ],
    [
      "a program that is not there",
      "> shop@1.0.0 build\n> vite build\n\nsh: 1: vite: not found\nnpm error Lifecycle script `build` failed with error:\nnpm error code 127",
      "sh: 1: vite: not found",
    ],
    [
      "make at the end",
      "cc -c main.c\nmain.c:3:5: error: 'x' undeclared\nmake: *** [Makefile:2: main.o] Error 1",
      "main.c:3:5: error: 'x' undeclared",
    ],
    [
      "cargo at the end",
      '   Compiling shop v0.1.0\nerror[E0425]: cannot find value `cart` in this scope\n --> src/main.rs:2:5\n  |\n2 |     cart\n  |     ^^^^ not found in this scope\n\nerror: could not compile `shop` (bin "shop") due to 1 previous error',
      "error[E0425]: cannot find value `cart` in this scope",
    ],
    [
      "a stack keeps its first line",
      `/srv/a.js:1\nTypeError: Cannot read properties of undefined (reading 'b')\n${lines(9, "    at step")}\n\nNode.js v22.0.0`,
      "TypeError: Cannot read properties of undefined (reading 'b')",
    ],
    [
      "many errors of a compiler, and a count at the end",
      `${Array.from({ length: 8 }, (_, index) => `src/a.ts(${index + 1},1): error TS2304: Cannot find name 'x${index}'.`).join("\n")}\nFound 8 errors in src/a.ts:1`,
      "src/a.ts(1,1): error TS2304: Cannot find name 'x0'.",
    ],
    [
      "a line of the program that names the error is none",
      "Traceback (most recent call last):\n  File \"/srv/a.py\", line 2, in f\n    if n == 0: raise ValueError('bad n')\n               ^^^^^^^^^^^^^^^^^^^^^^^\nValueError: bad n",
      "ValueError: bad n",
    ],
    [
      "make says only that a command failed",
      "cat gone.txt\ncat: gone.txt: No such file or directory\nmake: *** [Makefile:2: all] Error 1",
      "cat: gone.txt: No such file or directory",
    ],
    [
      "a linter",
      "/srv/shop/a.js\n  3:1  error  'x' is never used  no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)",
      "3:1  error  'x' is never used  no-unused-vars",
    ],
    [
      "vitest counts first and then names the test",
      " ❯ a.test.ts (2 tests | 1 failed) 12ms\n   × adds the tax 5ms\n     → expected 1 to be 2 // Object.is equality",
      "× adds the tax 5ms",
    ],
    [
      "a test that failed, among names that sound like it",
      "ok 1 - shows an error when the save failed\nnot ok 2 - adds the tax\n  error: expected 12",
      "not ok 2 - adds the tax",
    ],
    [
      "a file that is not there for the first command, and the real reason of the second",
      "rm: cannot remove 'dist/old.js': No such file or directory\na.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    ],
    [
      "git that has nothing to say about a version, and a compiler",
      "fatal: not a git repository (or any of the parent directories): .git\na.c:1:20: error: 'x' undeclared (first use in this function)\nmake: *** [Makefile:6: ver] Error 1",
      "a.c:1:20: error: 'x' undeclared (first use in this function)",
    ],
    [
      "git alone",
      "fatal: The current branch work has no upstream branch.\nTo push the current branch and set the remote as upstream, use",
      "fatal: The current branch work has no upstream branch.",
    ],
    [
      "a program that is not there, in front of what npm says of it",
      "sh: 1: vite: not found\nnpm error Lifecycle script `build` failed with error:",
      "sh: 1: vite: not found",
    ],
    [
      "an error with a name, and what is closed behind it",
      `Seeding\nTypeError: Cannot read properties of undefined (reading 'price')\n${lines(8, "closing pool")}\nError: pool closed`,
      "TypeError: Cannot read properties of undefined (reading 'price')",
    ],
    [
      "vite with a file that is not there, as it prints it",
      'vite v6.4.1 building for production...\ntransforming...\n✓ 1 modules transformed.\n✗ Build failed in 38ms\nerror during build:\nCould not resolve "./gone.js" from "w/main.js"\nfile: /srv/shop/w/main.js\n    at getRollupError (file:///srv/shop/node_modules/rollup/dist/es/shared/parseAst.js:356:41)\n    at error (file:///srv/shop/node_modules/rollup/dist/es/shared/parseAst.js:352:42)',
      'Could not resolve "./gone.js" from "w/main.js"',
    ],
    [
      "npm in a folder without package.json",
      "npm error code ENOENT\nnpm error syscall open\nnpm error path /srv/empty/package.json\nnpm error errno -2\nnpm error enoent Could not read package.json: Error: ENOENT: no such file or directory, open '/srv/empty/package.json'\nnpm error enoent This is related to npm not being able to find a file.\nnpm error enoent\nnpm error A complete log of this run can be found in: /srv/log",
      "npm error enoent Could not read package.json: Error: ENOENT: no such file or directory, open '/srv/empty/package.json'",
    ],
    [
      "tar and an archive that is not there",
      "tar (child): release.tgz: Cannot open: No such file or directory\ntar (child): Error is not recoverable: exiting now\ntar: Child returned status 2\ntar: Error is not recoverable: exiting now",
      "tar (child): release.tgz: Cannot open: No such file or directory",
    ],
    [
      "a test whose name sounds like it",
      "TAP version 13\n# Subtest: shows an error when saving failed\nok 1 - shows an error when saving failed\n# Subtest: adds the tax\nnot ok 2 - adds the tax",
      "not ok 2 - adds the tax",
    ],
    [
      "a plain exception of python",
      'Traceback (most recent call last):\n  File "/srv/feed.py", line 3, in <module>\n    raise Exception("the feed is empty")\nException: the feed is empty',
      "Exception: the feed is empty",
    ],
    [
      "an exception of java",
      'Exception in thread "main" java.lang.IllegalStateException: no till is open\n\tat Shop.main(Shop.java:5)',
      'Exception in thread "main" java.lang.IllegalStateException: no till is open',
    ],
    [
      "pip",
      "Looking in indexes: https://pypi.org/simple\nERROR: Could not find a version that satisfies the requirement nothing-here (from versions: none)\nERROR: No matching distribution found for nothing-here",
      "ERROR: Could not find a version that satisfies the requirement nothing-here (from versions: none)",
    ],
    [
      "two problems of one kind",
      `error: a.js has no title\n${lines(8, "checking page")}\nerror: b.js has no title`,
      "error: a.js has no title",
    ],
    [
      "a problem that was gone around, and a bare end",
      'Applying 0001 ... ok\nError: relation "orders" already exists, 0002 skipped\nApplying 0003 ... ok\nMigration failed',
      'Error: relation "orders" already exists, 0002 skipped',
    ],
  ])("%s", (_name, text, expected) => {
    expect(why(text)).toBe(expected);
  });

  it("takes no place in a program for a reason", () => {
    for (const line of [
      "    at getRollupError (file:///srv/parseAst.js:356:41)",
      "    at async loadError (/srv/a.js:3:5)",
      "    at new ShopError (C:\\\\shop\\\\a.js:3:5)",
      "    at node:internal/errors:865:9",
      "\tat Shop.failed(Shop.java:5)",
    ])
      expect(saysWhy(line), line).toBe(false);
    expect(saysWhy("at least one test failed")).toBe(true);
  });

  it("knows a line of a linter without the blanks in front of it", () => {
    expect(saysWhy("3:1  error  'x' is never used  no-unused-vars")).toBe(true);
    expect(saysWhy("3:1  warning  'x' is never used  no-unused-vars")).toBe(false);
  });

  it("is the line that only says so when there is no other", () => {
    expect(why("Uploading 3 files\nBuild failed in 3s")).toBe("Build failed in 3s");
    expect(why(`Error: could not read the cache, going on without it\n${lines(12)}`)).toBe(
      "Error: could not read the cache, going on without it",
    );
  });

  it("is none in ordinary output", () => {
    expect(why("Error rate: 0%\n0 errors\nNo errors found\nDone in 3s")).toBeUndefined();
    expect(why("src/a.ts:12:const x = 1;\nsrc/b.ts:3:5: warning: unused")).toBeUndefined();
  });

  it("does not take long for a long output", () => {
    const text = `${"error table: x ".repeat(200)}\n`.repeat(1_300);
    const from = performance.now();
    expect(why(text)).toBeUndefined();
    expect(performance.now() - from).toBeLessThan(4_000);
  });
});
