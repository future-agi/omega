import { describe, expect, it } from "vitest";
import { scanContent, sha256Hex, sourceUnits } from "./benchmark-name-lint.test-support.js";

// A template literal nested inside a ${...} expression is read as a template, and the outer template resumes after the
// matching brace, so backtick parity holds for the rest of the file. Names are invented.

const hard = new Set([sha256Hex("mirabel"), sha256Hex("zorvex quillan")]);
const soft = new Set<string>();
const scan = (source: string): number => scanContent(source, hard, soft).hard;

const HTML_FIXTURE = 'const html = `<ul>${turns.map((t) => `<li>${t}</li> Mirabel`).join("")}</ul>`;';

describe("speaker-name lint inside nested templates", () => {
  it("scans a name in a template nested in an expression", () => {
    expect(scan(HTML_FIXTURE)).toBe(1);
  });

  it("reads the closing HTML tag as template text, not as a regex", () => {
    const units = sourceUnits(HTML_FIXTURE);
    expect(units.regexes).toEqual([]);
    expect(units.literals.some((text) => text.includes("</li> Mirabel"))).toBe(true);
  });

  it("keeps backtick parity: a later string in the same file is still scanned", () => {
    const source = `${HTML_FIXTURE}\nconst s = "Zorvex Quillan: hi";`;
    expect(scan(source)).toBe(2);
    expect(sourceUnits(source).literals).toContain("Zorvex Quillan: hi");
  });

  it("keeps code as code after the nested template", () => {
    const units = sourceUnits(`${HTML_FIXTURE}\nconst mirabelPlan = 1;\nconst t = \`plain\`;`);
    expect(units.identifiers.flat()).toContain("mirabel");
    expect(units.literals).toContain("plain");
  });

  it("reads a slash after a postfix non-null or increment as division", () => {
    // `done!` and `count++` end an operand, so the slash that follows divides and does not open a regex.
    const source = 'it("reports progress", () => {\n  const pct = `${done! / total}`; // ratio\n});\n'
      + 'it("keeps turns", () => {\n  const mirabelTurns = load();\n});\n';
    const units = sourceUnits(source);
    expect(units.regexes).toEqual([]);
    expect(units.identifiers.flat()).toContain("mirabel");
    expect(scan(source)).toBe(1);
    const increments = sourceUnits("const a = `${count++ / total} ${items[0]! / 2} ${(n)-- / 2}`;\nconst mirabelPlan = 1;");
    expect(increments.regexes).toEqual([]);
    expect(increments.identifiers.flat()).toContain("mirabel");
  });

  it("keeps a tagged template raw: a backslash separates words", () => {
    // A String.raw Windows path holds its backslashes at run time, so its words are users, the name and notes. The
    // fixture is joined from parts to keep a literal home-directory path out of this file.
    const windowsPath = ["C:", "Users", "Mirabel", "notes"].join("\\");
    expect(scan(`const dir = String.raw\`${windowsPath}\`;`)).toBe(1);
    expect(scan("const q = sql`SELECT 1 -- \\Zorvex\\Quillan`;")).toBe(1);
    const source = "const p = String.raw`C:\\Users\\${user}\\Mirabel`;\nconst s = \"Zorvex Quillan: hi\";";
    expect(scan(source)).toBe(2);
    expect(sourceUnits(source).literals).toContain("Zorvex Quillan: hi");
  });

  it("keeps an untagged template after a control-flow header or export default decoded", () => {
    expect(scan("if (ok) `\\x4Dirabel`;")).toBe(1);
    expect(scan("while (ok) `Zorvex\\x20Quillan`;")).toBe(1);
    expect(scan("export default `\\u{4D}irabel`;")).toBe(1);
    expect(sourceUnits("for (;;) `\\u004Dirabel`;").literals).toContain("Mirabel");
  });

  it("reads template text on both sides of an expression", () => {
    expect(scan("const a = `${x} Mirabel ${y}`;")).toBe(1);
    expect(scan("const b = `${`${`Mirabel`}`}`;")).toBe(1);
    expect(scan("const c = `${{ k: 1 }.k} Mirabel`;")).toBe(1);
  });
});
