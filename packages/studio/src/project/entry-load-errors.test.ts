// What a person reads when one entry of a project cannot load for a reason Node words badly: a .tsx file, a path alias of
// tsconfig.json, a decorator. Each names the file and the line, and a way out.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StudioBoundaryRefusal } from "../boundary/contracts.js";
import { importLoadError } from "./module-errors.js";
import { parseJsonWithComments, pathAliasOf } from "./tsconfig-paths.js";
import { UnsupportedSourceFile, unsupportedSourceOf } from "./unsupported-source.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-entry-errors-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
const write = (file: string, text: string): string => {
  const full = path.join(root, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
};
const errorOf = (error: unknown, module: string) =>
  importLoadError(error, { id: "desk", module, root });
const missingPackage = (name: string, importer: string) =>
  Object.assign(new Error(`Cannot find package '${name}' imported from ${importer}`), {
    code: "ERR_MODULE_NOT_FOUND",
  });

describe("a file of a kind Studio does not load", () => {
  it("names the line that imports it, through another file and past an import in a comment", () => {
    const card = write("src/lib/card.tsx", "export const card = 1;\n");
    write("src/agent.ts", 'import { mail } from "./mail.ts";\nexport const agent = mail;\n');
    write(
      "src/mail.ts",
      '// import { card } from "./lib/card.tsx";\n/* one\n   two */\nimport { card } from "./lib/card.tsx";\nexport const mail = card;\n',
    );
    expect(errorOf(new UnsupportedSourceFile(card), "./src/agent.ts")).toEqual({
      code: "module_failed",
      message:
        'Entry "desk": ./src/mail.ts:4 imports ./src/lib/card.tsx, and Studio does not load a .tsx file.',
      hint: "Move the code the entry needs into a .ts or .js file, or build this file to JavaScript and import the built file.",
    });
  });

  it("says so of the entry's own module, and of other kinds", () => {
    const page = write("src/page.tsx", "export const page = 1;\n");
    expect(errorOf(new UnsupportedSourceFile(page), "./src/page.tsx").message).toBe(
      'Entry "desk": ./src/page.tsx is a .tsx file, which Studio does not load.',
    );
    const style = write("src/style.css", "a {}\n");
    write("src/agent.ts", 'import "./style.css";\n');
    const said = errorOf(new UnsupportedSourceFile(style), "./src/agent.ts");
    expect(said.message).toBe(
      'Entry "desk": ./src/agent.ts:1 imports ./src/style.css, and Studio does not load a .css file.',
    );
    expect(said.hint).toContain("Read other files as data in your code.");
  });

  it("takes only the refusal for the kind of a file inside the project; every other refusal stays the worker's", () => {
    const refusal = (
      code: "SOURCE_FORMAT_UNSUPPORTED" | "POLICY_DENIED",
      details?: Record<string, string>,
    ) => new StudioBoundaryRefusal(code, "1", "project", "refused", details);
    const inside = path.join(root, "card.tsx");
    expect(
      unsupportedSourceOf(refusal("SOURCE_FORMAT_UNSUPPORTED", { unsupportedFile: inside }), root)
        ?.file,
    ).toBe(inside);
    expect(
      unsupportedSourceOf(
        refusal("SOURCE_FORMAT_UNSUPPORTED", {
          unsupportedFile: path.join(root, "..", "card.tsx"),
        }),
        root,
      ),
    ).toBeUndefined();
    expect(unsupportedSourceOf(refusal("SOURCE_FORMAT_UNSUPPORTED"), root)).toBeUndefined();
    expect(
      unsupportedSourceOf(refusal("POLICY_DENIED", { unsupportedFile: inside }), root),
    ).toBeUndefined();
    expect(unsupportedSourceOf(new Error("no refusal"), root)).toBeUndefined();
  });
});

describe("a path alias of tsconfig.json", () => {
  const PATHS =
    '{\n  // the editor reads "this"\n  "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"], "~shared": ["./src/shared/index.ts"], }, },\n}\n';

  it("is named as one, with the relative import that works", () => {
    write("tsconfig.json", PATHS);
    write("src/lib/greeting.ts", "export {};\n");
    const importer = write(
      "src/desk/agent.ts",
      'import { a } from "node:fs";\nimport { greet } from "@/lib/greeting";\n',
    );
    expect(errorOf(missingPackage("@/lib", importer), "./src/desk/agent.ts")).toEqual({
      code: "module_failed",
      message:
        'Entry "desk": ./src/desk/agent.ts:2 imports "@/lib/greeting", a path of tsconfig.json. Studio runs the code with Node, which does not read these paths.',
      hint: 'Import "../lib/greeting.ts", or name the folder under "imports" in package.json, which Node reads.',
    });
  });

  it("reads the tsconfig.json it extends, and an alias without a star", () => {
    write("base.json", PATHS);
    write("tsconfig.json", '{ "extends": "./base" }');
    const importer = write("src/agent.ts", 'import { s } from "~shared";\n');
    expect(pathAliasOf("~shared", importer, root)).toEqual({ file: undefined, outside: false });
    expect(errorOf(missingPackage("~shared", importer), "./src/agent.ts").hint).toBe(
      'Import the file by its relative path, or name the folder under "imports" in package.json, which Node reads.',
    );
  });

  it("leaves a package that is really missing as it was", () => {
    write("tsconfig.json", PATHS);
    const importer = write("src/agent.ts", 'import { z } from "zod";\n');
    expect(errorOf(missingPackage("zod", importer), "./src/agent.ts").code).toBe(
      "missing_dependency",
    );
    write("tsconfig.json", "{ broken");
    write("src/agent.ts", 'import { greet } from "@/lib/greeting";\n');
    expect(errorOf(missingPackage("@/lib", importer), "./src/agent.ts").code).toBe(
      "missing_dependency",
    );
  });

  it("reads JSON with comments without touching what a string says", () => {
    expect(
      parseJsonWithComments('{ "a//b": "/* no */", /* yes */ "c": [1, 2,], // end\n "d": ",}" }'),
    ).toEqual({ "a//b": "/* no */", c: [1, 2], d: ",}" });
  });
});

describe("a path of tsconfig.json that leads out of the project", () => {
  it("is said to, and no file there is named", () => {
    const home = root;
    root = path.join(home, "desk");
    write("../far/hi.ts", "export {};\n");
    write("tsconfig.json", '{ "compilerOptions": { "paths": { "@/*": ["../far/*"] } } }');
    const importer = write("src/agent.ts", 'import { hi } from "@/hi";\n');
    const said = errorOf(missingPackage("@/hi", importer), "./src/agent.ts");
    root = home;
    expect(said).toEqual({
      code: "module_failed",
      message:
        'Entry "desk": ./src/agent.ts:1 imports "@/hi", a path of tsconfig.json that leads out of the project. Studio loads only the project\'s own files and its packages.',
      hint: "Put the file inside the project and import it by its relative path.",
    });
  });
});

describe("a file that is no module", () => {
  const value = "made-up-value-7f3a";
  const unread = new SyntaxError("Invalid or unexpected token");
  const plain =
    'Entry "desk": importing ./src/agent.js failed: SyntaxError: Invalid or unexpected token';

  it("is not read for an error, whatever the entry's module imports or a link is called", () => {
    write("src/settings.json", `{ "a": "k;@${value}",\n@${value}\nclass A {} }\n`);
    write("src/.env.local", `A=1\n@${value}\nclass A {}\n`);
    write("src/notes", `@${value}\nclass A {}\n`);
    symlinkSync(path.join(root, "src/.env.local"), path.join(root, "src/linked.js"));
    for (const name of ["settings.json", ".env.local", "notes", "linked.js"]) {
      write("src/agent.js", `import "./${name}";\nconst broken = 'not closed;\n`);
      const said = errorOf(unread, "./src/agent.js");
      expect(said.message).toBe(plain);
      expect(JSON.stringify(said)).not.toContain(value);
    }
  });

  it("and the text of a module is not repeated either: a decorator is only a line", () => {
    write("src/agent.js", `@${value.replaceAll("-", "_")}("${value}")\nexport class A {}\n`);
    const said = JSON.stringify(errorOf(unread, "./src/agent.js"));
    expect(said).toContain("./src/agent.js:1 uses a decorator");
    expect(said).not.toContain("made");
  });
});

describe("a .cjs module that requires a file another entry failed on", () => {
  it("names the line and the kind, not a bug in Node.js", () => {
    write("src/lib/card.tsx", "export const card = 1;\n");
    write(
      "src/agent.cjs",
      'const fs = require("node:fs");\nmodule.exports = require("./lib/card.tsx");\n',
    );
    // Node 22.18's words.
    const again = Object.assign(
      new Error(
        "This is caused by either a bug in Node.js or incorrect usage of Node.js internals.\nPlease open an issue with this stack trace",
      ),
      { code: "ERR_INTERNAL_ASSERTION" },
    );
    expect(errorOf(again, "./src/agent.cjs").message).toBe(
      'Entry "desk": ./src/agent.cjs:2 imports ./src/lib/card.tsx, and Studio does not load a .tsx file.',
    );
    write("src/agent.cjs", 'module.exports = require("node:fs");\n');
    expect(errorOf(again, "./src/agent.cjs").message).toBe(
      'Entry "desk": importing ./src/agent.cjs failed: Error: ERR_INTERNAL_ASSERTION',
    );
  });
});

describe("a decorator", () => {
  const unread = new SyntaxError("Invalid or unexpected token");

  it("is named with its line, past a comment that only looks like one", () => {
    write("src/agent.ts", 'import "./tools.ts";\n');
    write(
      "src/tools.ts",
      "/**\n * @param a nothing\n * @returns b\n */\nfunction dec() {}\n\n@dec.class({ a: 1 })\nexport class Tools {}\n",
    );
    const said = errorOf(unread, "./src/agent.ts");
    expect(said.message).toBe(
      'Entry "desk": ./src/tools.ts:7 uses a decorator, which Node cannot run.',
    );
    expect(said.hint).toContain("build the file to JavaScript");
  });

  it("is found on a method, behind export, and above another decorator with a class in the next line", () => {
    for (const [text, line] of [
      ["export class Desk {\n  @tool({ name: f(1) })\n  async answer(a = g(2)) {}\n}\n", 2],
      ["const x = 1;\nexport @log class Desk {}\n", 2],
      ["\n@one\n@two({ a: 1 })\nexport default abstract class Desk {}\n", 2],
    ] as const) {
      write("src/agent.ts", text);
      expect(errorOf(unread, "./src/agent.ts").message).toBe(
        `Entry "desk": ./src/agent.ts:${line} uses a decorator, which Node cannot run.`,
      );
    }
  });

  it("is never made up: an @ in a string, a template, a comment or before anything else is none", () => {
    for (const text of [
      'const mail = "a@b.c";\n',
      "const css = `\n@media print { }\n@page class { }\n`;\n",
      "run(); // `\n/* \n@log\nclass A {} */\n",
      "@media print { }\n",
      "@charset;\n",
    ]) {
      write("src/agent.ts", `${text}const broken = 'not closed;\n`);
      expect(errorOf(unread, "./src/agent.ts")).toEqual({
        code: "module_failed",
        message:
          'Entry "desk": importing ./src/agent.ts failed: SyntaxError: Invalid or unexpected token',
        hint: "To see the whole error, run `node ./src/agent.ts`. Repair the cause and save the file.",
      });
    }
  });
});
