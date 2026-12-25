import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * What steps back does so by its colour alone (readable-palette.ts). The terminal's faint attribute halves whatever
 * colour it finds: the hint grey of the dark theme, 4.1 to 1 on black, was drawn at 1.8 to 1 in twenty places. So no
 * component of the chat asks Ink for `dimColor`, and no text writes the faint attribute or "bright black", which several
 * terminal schemes draw as their background. Where there is no colour at all, a palette's own value `dim` does it.
 */
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ROOTS = ["chat", "chat-render.ts", "chat-cognition-header.ts"];

const DIM_PROPERTY = /^(?:dimColor|border(?:Top|Right|Bottom|Left)?DimColor)$/;
/** An SGR sequence, its parameters captured. */
const SGR = new RegExp(`${String.fromCharCode(27)}\\[([0-9;]*)m`, "g");

function sources(at: string): string[] {
  const full = path.join(SRC, at);
  if (/\.tsx?$/.test(at)) return [at];
  return readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    const next = path.join(at, entry.name);
    if (entry.isDirectory()) return sources(next);
    return /\.tsx?$/.test(entry.name) && !/\.(?:test|test-helper)\.tsx?$/.test(entry.name)
      ? [next]
      : [];
  });
}

/** Whether an SGR sequence sets faint (2) or bright black (90); the numbers inside an extended colour are not attributes. */
function setsFaint(parameters: string): boolean {
  const codes = parameters.split(";").map(Number);
  for (let i = 0; i < codes.length; i += 1) {
    if (codes[i] === 38 || codes[i] === 48) i += codes[i + 1] === 5 ? 2 : 4;
    else if (codes[i] === 2 || codes[i] === 90) return true;
  }
  return false;
}

/** The places in one file, read from its syntax tree, so that a comment about the attribute is no use of it. */
function dimmed(name: string, text: string): string[] {
  const file = ts.createSourceFile(
    name,
    text,
    ts.ScriptTarget.Latest,
    true,
    name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: string[] = [];
  const report = (node: ts.Node, what: string): void => {
    found.push(`${name}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${what}`);
  };
  const visit = (node: ts.Node): void => {
    const property =
      ts.isJsxAttribute(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node)
        ? node.name.getText(file)
        : undefined;
    if (property !== undefined && DIM_PROPERTY.test(property)) report(node, property);
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      if ([...node.text.matchAll(SGR)].some((match) => setsFaint(match[1] ?? "")))
        report(node, "raw faint or bright black");
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("no text gets a second dimming on top of its colour", () => {
  it("nothing under src/chat asks for the faint attribute", () => {
    const files = ROOTS.flatMap(sources);
    expect(files.length).toBeGreaterThan(200);
    const found = files.flatMap((name) => {
      const text = readFileSync(path.join(SRC, name), "utf8");
      return /dimColor|\[[0-9;]*m/i.test(text) ? dimmed(name, text) : [];
    });
    expect(found).toEqual([]);
  });

  it.each([
    ["an attribute", "<Text color={theme.dim} dimColor>x</Text>", 1],
    ["an attribute with a condition", "<Text color={theme.muted} dimColor={!failed}>x</Text>", 1],
    ["a spread", "<Text color={c} {...(hint ? { dimColor: true } : {})}>x</Text>", 1],
    ["a frame", "<Box borderColor={theme.glow} borderDimColor />", 1],
    ["the escape code", 'const dim = "\\x1b[2m";', 1],
    ["faint beside a colour", 'const hint = "\\u001b[2;36m";', 1],
    ["bright black in a template", "const line = `\\x1b[1;90m${x}`;", 1],
    ["a comment about it", "// no `dimColor` here\nconst a = 1; /* \\x1b[2m */", 0],
    ["a 24-bit colour, whose code holds a 2", 'const accent = "\\x1b[38;2;90;2;90m";', 0],
  ])("finds %s", (_what, code, count) => {
    expect(dimmed("sample.tsx", code)).toHaveLength(count);
  });
});
