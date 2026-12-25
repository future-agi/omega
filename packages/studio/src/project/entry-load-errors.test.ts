// What a person reads when one entry of a project cannot load for a reason Node words badly: a .tsx file, a path alias of
// tsconfig.json, a decorator. Each names the file and the line, and a way out.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
        'Entry "desk": ./src/desk/agent.ts:2 imports "@/lib/greeting", a path of tsconfig.json ("@/*"). Studio runs the code with Node, which does not read these paths.',
      hint: 'Import "../lib/greeting.ts", or name the folder under "imports" in package.json, which Node reads.',
    });
  });

  it("reads the tsconfig.json it extends, and an alias without a star", () => {
    write("base.json", PATHS);
    write("tsconfig.json", '{ "extends": "./base" }');
    const importer = write("src/agent.ts", 'import { s } from "~shared";\n');
    expect(pathAliasOf("~shared", importer, root)).toEqual({ pattern: "~shared", file: undefined });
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
      'Entry "desk": ./src/tools.ts:7 uses the decorator @dec.class, which Node cannot run.',
    );
    expect(said.hint).toContain("build the file to JavaScript");
  });

  it("is found on a constructor's parameter too, and never made up", () => {
    write(
      "src/agent.ts",
      "export class Desk {\n  constructor(@Inject() private a: string) {}\n}\n",
    );
    expect(errorOf(unread, "./src/agent.ts").message).toContain(
      "./src/agent.ts:2 uses the decorator @Inject",
    );
    write("src/agent.ts", 'const mail = "a@b.c";\nconst broken = #;\n');
    expect(errorOf(unread, "./src/agent.ts")).toEqual({
      code: "module_failed",
      message:
        'Entry "desk": importing ./src/agent.ts failed: SyntaxError: Invalid or unexpected token',
      hint: null,
    });
  });
});
