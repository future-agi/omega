import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { introducedSyntaxProblem } from "./edit-syntax-check.js";

/** What is wrong with a file that is written new. */
const problem = (file: string, text: string) => introducedSyntaxProblem(file, "", text);

describe("damage an edit does", () => {
  it.each([
    ["a.ts", "function f() {\n  g(1;\n}\n", 3, '"}" does not close "(" from line 2'],
    ["a.ts", "const a = [1, 2;\n", 1, '"[" opened here is never closed'],
    ["a.ts", "const a = `x ${b + `y ${c} z`;\n", 1, '"${" opened here is never closed'],
    [
      "a.ts",
      "const a = 1;\nconst b = `x ${a} y;\n",
      2,
      "a template string opened here is never closed",
    ],
    ["a.ts", "const a = 'x;\nconst b = 1;\n", 1, "a string opened here is never closed"],
    [
      "a.tsx",
      "const a = <p>Don't {b.map((x) => (<i>{x}</i>)}</p>;\n",
      1,
      '"}" does not close "(" from line 1',
    ],
    [
      "a.py",
      "def f():\nreturn 1\n",
      2,
      'an indented block is missing before this line, after the ":"',
    ],
    [
      "a.py",
      "def f():\n    return 1\n      x = 2\n",
      3,
      "the line is indented, but no block starts above it",
    ],
    ["a.py", "if a:\n        b()\n    c()\n", 3, "the indentation fits no block above it"],
    ["a.py", "if a:\n\tb()\n        c()\n", 3, "the indentation mixes tabs and spaces"],
    ["a.py", 'x = """abc\n', 1, "a string opened here is never closed"],
    ["a.py", "x = f(1,\n", 1, '"(" opened here is never closed'],
    ["a.py", "class A:\n", 1, 'an indented block is missing after the ":"'],
    ["a.json", '{\n  "a": 1,\n}\n', 3, "the file is no longer valid JSON"],
    ["a.rs", "fn f() { let a = vec![1; }\n", 1, '"}" does not close "[" from line 1'],
    ["a.go", "func f() {\n", 1, '"{" opened here is never closed'],
    ["a.c", "/* a\nint b;\n", 1, "a comment opened here is never closed"],
    [
      "notes.md",
      "a\n<<<<<<< ours\nb\n=======\nc\n>>>>>>> theirs\n",
      2,
      "a merge conflict marker is left in the file",
    ],
  ])("in %s: %j", (file, text, line, message) => {
    expect(problem(file, text)).toEqual({ line, message });
  });

  it("is not reported when the file had it before", () => {
    expect(introducedSyntaxProblem("a.ts", "f(;\n", "f(;\ng(;\n")).toBeUndefined();
    expect(introducedSyntaxProblem("a.json", "// not json\n{}", "// not json\n{")).toBeUndefined();
    expect(introducedSyntaxProblem("a.ts", "f();\n", "f(;\n")).toMatchObject({ line: 1 });
  });

  it("is described without any text of the file", () => {
    for (const [file, text] of [
      ["a.json", '{"token": "sk-very-secret", }'],
      ["a.py", "token = 'sk-very-secret\n"],
      ["a.ts", 'const token = "sk-very-secret\n'],
    ] as const)
      expect(JSON.stringify(problem(file, text))).not.toContain("secret");
  });
});

describe("text that is fine", () => {
  it.each([
    ["a.ts", "const a = /[(]/.test(b) ? c / d : `${e(`${f}`)} }`;\n"],
    ["a.ts", "const a = [\n  /[(]/,\n  // a date: 1/2\n  /[{]/d, /* or */ /[[]/,\n];\n"],
    ["a.ts", "list.filter((s) => /[{(]/u.test(s)); // {\n"],
    ["a.ts", "const a = 'it\\'s {'; /* ( */ const b = \"\\\"[\";\n"],
    ["a.js", "const a = 'line \\\n  two {';\n"],
    ["a.jsx", "const a = <p>1) Don't say \"hi: see http://x.example/a) {b}</p>;\n"],
    ["a.tsx", "const a = (<a href='http://x'>http://x</a>);\n"],
    [
      "a.py",
      'def f(a: dict = {"x": 1}):\n    """Doc: (\n  odd\n"""\n    return a[1:\n  2]\n\n\n# note\nx = lambda: 1\n',
    ],
    ["a.py", "if a and \\\n  b:\n    pass\nelif c: pass\nelse:  # why:\n\n    # note\n    pass\n"],
    ["a.py", "x = f\"{d['a']}\" + rb'\\'' + '''a'b'''\n"],
    ["a.py", "class A:\n\tdef f(self):\n\t\treturn 1\n\n\tdef g(self): ...\n"],
    ["a.py", "\r\nif a:\r\n    b()\r\nelse:\r\n    c()\r\n"],
    [
      "a.rs",
      "fn f<'a, 'b>(x: &'a str) -> char { match x.as_bytes()[0] { b'{' => '(', _ => '\\'' } }\n",
    ],
    ["a.rs", 'const A: &str = r#"{"a": ["#; /* /* { */ */ const B: &str = "two\n( lines";\n'],
    [
      "a.c",
      "#ifdef A\nif (a) {\n#else\nif (b) {\n#endif\n}\nchar c = '{'; int d = L'(';\n#define OPEN {\\\n (\n",
    ],
    ["a.cpp", 'auto a = R"x({ ( )" )x"; int b = 1\'000\'000;\n'],
    ["a.cs", 'var a = @"C:\\"; var b = $@"x ""{ \n"" y";\n  #region don\'t (\n'],
    ["a.java", 'String a = """\n  { "x"\n  """; char b = \'}\';\n'],
    ["a.kt", 'val a = "${if (x) "a" else "b"}"; /* /* ( */ */\n'],
    ["a.swift", '#if DEBUG\nlet a = 1\n#endif\nbutton.add(\n  #selector(tap),\n  "\\(b)")\n'],
    ["a.go", "var a = `{ \\`; var b = '\\''; var c = '{'\n"],
    ["a.css", "a::before { content: '}'; background: url(http://x/y) } /* { */\n"],
    ["a.json", '\u{FEFF}{"__proto__": {"x": 1}}'],
    ["tsconfig.json", "{ // a comment\n}"],
    ["a.md", "Title\n=======\n(\n"],
    ["a.unknown", "((("],
    ["Makefile", "((("],
    ["constructor", "((("],
    ["a.__proto__", "((("],
  ])("raises nothing in %s: %j", (file, text) => {
    expect(problem(file, text)).toBeUndefined();
  });

  it("raises nothing in sources of this package", () => {
    const folder = import.meta.dirname;
    const files = readdirSync(folder)
      .filter((name) => /^(?:edit|file|tool|shell)-.*\.ts$/u.test(name))
      .slice(0, 60);
    expect(files.length).toBeGreaterThan(30);
    const alarms = files.flatMap((name) => {
      const found = problem(name, readFileSync(path.join(folder, name), "utf8"));
      return found === undefined ? [] : [`${name}:${found.line} ${found.message}`];
    });
    expect(alarms).toEqual([]);
  }, 60_000);

  it("does not change what every object inherits", () => {
    const before = Object.getOwnPropertyNames(Object.prototype).length;
    problem(
      "a.json",
      '{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}}',
    );
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.getOwnPropertyNames(Object.prototype)).toHaveLength(before);
  });
});

describe("a very long file", () => {
  // The worst text for each scan: many starts of something that never ends.
  it.each([
    ["a.ts", "/ "],
    ["a.ts", "`${"],
    ["a.tsx", "' "],
    ["a.c", "# "],
    ["a.c", "#else\n"],
    ["a.rs", "r#"],
    ["a.rs", "/*"],
    ["a.py", "\\"],
    ["a.py", " \n("],
    ["a.json", "["],
    ["a.md", "<<<<<<< \n"],
  ])("takes no more than a moment in %s for many %j", (file, piece) => {
    const text = piece.repeat(Math.floor(900_000 / piece.length));
    const start = performance.now();
    introducedSyntaxProblem(file, "", text);
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  it("is not looked at beyond the limit", () => {
    expect(problem("a.json", "[".repeat(1_000_001))).toBeUndefined();
  });
});
