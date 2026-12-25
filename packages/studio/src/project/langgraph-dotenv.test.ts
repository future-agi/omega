import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LANGGRAPH_DOTENV_MAX_BYTES, parseLangGraphDotenv, readLangGraphDotenv } from "./langgraph-dotenv.js";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const project = (): string => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-dotenv-")));
  directories.push(root);
  return root;
};
const parsed = (text: string): Record<string, string> => Object.fromEntries(parseLangGraphDotenv(text).map((item) => [item.key, item.value]));

// Every expectation below is what python-dotenv 1.x `DotEnv(...).dict()` returns, the parser langgraph-api 0.18.3 uses
// for a langgraph.json `env` string (compared against python-dotenv directly when this file was written).
describe("langgraph.json env dotenv parsing (python-dotenv rules)", () => {
  it.each([
    ["plain pairs", "A=1\nB=two words\n", { A: "1", B: "two words" }],
    ["export prefix and spaces around =", "export A=1\n  export B = 2\n", { A: "1", B: "2" }],
    ["comments, quotes and escapes", "# c\nA=1 # trailing\nB='x # y'\nC=\"q\\n\\\"z\\\"\"\n", { A: "1", B: "x # y", C: 'q\n"z"' }],
    ["multi-line quoted values and escaped single quotes", "M=\"line1\nline2\"\nN='a\\'b'\n", { M: "line1\nline2", N: "a'b" }],
    ["a bare key, a missing key and a good line after them", "NOEQ\nA=1\n=bad\nB=2\n", { A: "1", B: "2" }],
    ["references to earlier names, defaults and single quotes", "A=1\nB=${A}x\nC=${NOPE:-dflt}\nD=${NOPE}\nE='${A}'\n", { A: "1", B: "1x", C: "dflt", D: "", E: "1" }],
    ["empty values", "A=\nB=''\nC=\"\"\n", { A: "", B: "", C: "" }],
    ["CRLF line ends", "A=1\r\nB=2\r\n", { A: "1", B: "2" }],
    ["a quoted key and trailing spaces", "'QK'=v\nA = spaced value  \n", { QK: "v", A: "spaced value" }],
    ["a repeated key keeps the last value", "A=1\nA=2\n", { A: "2" }],
    ["# only starts a comment after whitespace", "A=a#b\nB=a #b\n", { A: "a#b", B: "a" }],
    ["an unterminated quote skips that line", "  # indented comment\nA=\"unterminated\nB=2\n", { B: "2" }],
    ["backslash escapes", "A=x y z\\n\nB=\"t\\tu\\\\v\"\n", { A: "x y z\\n", B: "t\tu\\v" }],
    ["a bare export", "export\nexport A\nexport  B=2\n", { B: "2" }]
  ] as const)("%s", (_name, text, expected) => {
    expect(parsed(text)).toEqual(expected);
  });

  it("reports the 1-based line each variable starts on", () => {
    expect(parseLangGraphDotenv("# one\n\nA=1\nB=\"x\ny\"\nC=3\n").map((item) => [item.key, item.line]))
      .toEqual([["A", 3], ["B", 4], ["C", 6]]);
  });

  it("does not read the host environment through a reference", () => {
    process.env["OMEGA_DOTENV_HOST_ONLY"] = "host-value";
    try { expect(parsed("A=${OMEGA_DOTENV_HOST_ONLY}\nB=${OMEGA_DOTENV_HOST_ONLY:-d}\n")).toEqual({ A: "", B: "d" }); }
    finally { delete process.env["OMEGA_DOTENV_HOST_ONLY"]; }
  });
});

describe("reading the dotenv file a langgraph.json names", () => {
  it("reads a project-relative regular file", () => {
    const root = project();
    writeFileSync(path.join(root, ".env"), "A=1\n");
    mkdirSync(path.join(root, "config"));
    writeFileSync(path.join(root, "config", "prod.env"), "B=2\n");
    expect(readLangGraphDotenv(root, ".env").map((item) => item.key)).toEqual(["A"]);
    expect(readLangGraphDotenv(root, "./.env").map((item) => item.key)).toEqual(["A"]);
    expect(readLangGraphDotenv(root, "config/prod.env").map((item) => item.key)).toEqual(["B"]);
  });

  it("refuses a missing file by name", () => {
    const root = project();
    expect(() => readLangGraphDotenv(root, ".env")).toThrow(/^langgraph\.json env file \.env does not exist\.$/);
    writeFileSync(path.join(root, ".env.example"), "OPENAI_API_KEY=\n");
    expect(() => readLangGraphDotenv(root, ".env")).toThrow("langgraph.json env file .env does not exist. Copy the example first: cp .env.example .env");
  });

  it("refuses paths outside the project, directories and symbolic links", () => {
    const root = project();
    const outside = project();
    writeFileSync(path.join(outside, "secret.env"), "A=1\n");
    mkdirSync(path.join(root, "dir"));
    writeFileSync(path.join(root, "real.env"), "A=1\n");
    symlinkSync(path.join(outside, "secret.env"), path.join(root, "escape.env"));
    symlinkSync(path.join(root, "real.env"), path.join(root, "inside-link.env"));
    for (const setting of ["../x.env", path.join(outside, "secret.env"), "a/../../x.env", "."]) {
      expect(() => readLangGraphDotenv(root, setting), setting).toThrow("must stay inside the project");
    }
    for (const setting of ["dir", "escape.env", "inside-link.env"]) {
      expect(() => readLangGraphDotenv(root, setting), setting).toThrow("must be a regular file inside the project without symbolic links");
    }
  });

  it("refuses an oversized file and one with a NUL byte, without quoting content", () => {
    const root = project();
    writeFileSync(path.join(root, "big.env"), `A=${"x".repeat(LANGGRAPH_DOTENV_MAX_BYTES)}\n`);
    writeFileSync(path.join(root, "nul.env"), "A=sec\u0000ret\n");
    expect(() => readLangGraphDotenv(root, "big.env")).toThrow(`larger than ${LANGGRAPH_DOTENV_MAX_BYTES} bytes`);
    expect(() => readLangGraphDotenv(root, "nul.env")).toThrow("contains a NUL byte");
    try { readLangGraphDotenv(root, "nul.env"); } catch (error) { expect((error as Error).message).not.toContain("sec"); }
  });
});

describe("langgraph.json env dotenv hardening (lens r1 repairs)", () => {
  it("refuses a ${NAME} expansion past 65536 characters by line, never by value, before it grows further", () => {
    const chain = [`X1=${"a".repeat(1000)}`, ...Array.from({ length: 24 }, (_, i) => `X${i + 2}=\${X${i + 1}}\${X${i + 1}}`)].join("\n");
    let message = "";
    try { parseLangGraphDotenv(chain); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/^LangGraph env file line 8 expands past 65536 characters\.$/);
    expect(message).not.toContain("aaaa");
  });

  it("allows a value of exactly 65536 characters and refuses one more", () => {
    expect(parseLangGraphDotenv(`A=${"a".repeat(65536)}\n`)[0]!.value).toHaveLength(65536);
    expect(() => parseLangGraphDotenv(`A=${"a".repeat(65537)}\n`)).toThrow("line 1 expands past 65536 characters");
    expect(() => parseLangGraphDotenv(`A=${"a".repeat(40000)}\nB=\${A}\${A}\n`)).toThrow("line 2 expands past 65536 characters");
  });

  it("stops at more than 100 distinct variables while parsing, and counts a repeated key once", () => {
    const names = (count: number): string => Array.from({ length: count }, (_, i) => `V${i}=1`).join("\n");
    expect(parseLangGraphDotenv(names(100))).toHaveLength(100);
    expect(() => parseLangGraphDotenv(names(101))).toThrow("LangGraph env file sets more than 100 variables.");
    expect(parseLangGraphDotenv(`${names(100)}\nV0=2\n`)).toHaveLength(100);
  });

  it("numbers lines for CR, CRLF and LF line ends alike", () => {
    for (const eol of ["\r", "\r\n", "\n"]) {
      expect(parseLangGraphDotenv(["A=1", "B=\"x", "y\"", "C=3", ""].join(eol)).map((item) => [item.key, item.line]), JSON.stringify(eol))
        .toEqual([["A", 1], ["B", 2], ["C", 4]]);
    }
  });

  it("refuses an absolute path (even inside the project), a .. segment and a backslash, as registry.py does", () => {
    const root = project();
    writeFileSync(path.join(root, ".env"), "A=1\n");
    mkdirSync(path.join(root, "a"));
    writeFileSync(path.join(root, "a", "b.env"), "A=1\n");
    for (const setting of [path.join(root, ".env"), "a/../.env", "./a/../a/b.env", "a\\b.env", "..\\.env"]) {
      expect(() => readLangGraphDotenv(root, setting), setting).toThrow("must stay inside the project");
    }
    expect(readLangGraphDotenv(root, "a/b.env").map((item) => item.key)).toEqual(["A"]);
  });

  it("does not echo control characters from the setting into an error", () => {
    let message = "";
    try { readLangGraphDotenv(project(), "x\ny\u001b[31m.env"); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("does not exist");
    expect(message).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it("refuses a file reached through a symbolic-linked directory and a named pipe", () => {
    const root = project();
    const outside = project();
    writeFileSync(path.join(outside, "x.env"), "A=1\n");
    symlinkSync(outside, path.join(root, "linked"));
    expect(() => readLangGraphDotenv(root, "linked/x.env")).toThrow("without symbolic links");
    execFileSync("mkfifo", [path.join(root, "pipe.env")]);
    expect(() => readLangGraphDotenv(root, "pipe.env")).toThrow("must be a regular file");
  });
});

describe("the langgraph.json env setting in an error line (fi-security P3)", () => {
  it("shows C0, C1 and bidi controls JSON-quoted as \\uXXXX, so a crafted name cannot forge or reorder a line", () => {
    const root = project();
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["a\u001bb.env", '"a\\u001bb.env"'],
      ["a\u0085b.env", '"a\\u0085b.env"'],
      ["a\u009bb.env", '"a\\u009bb.env"'],
      ["a\u200fb.env", '"a\\u200fb.env"'],
      ["a\u202eb.env", '"a\\u202eb.env"'],
      ["a\u2066b.env", '"a\\u2066b.env"']
    ];
    for (const [setting, shown] of cases) {
      let message = "";
      try { readLangGraphDotenv(root, setting); } catch (error) { message = (error as Error).message; }
      expect(message).toBe(`langgraph.json env file ${shown} does not exist.`);
      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u);
    }
  });

  it("shows a plain name as typed", () => {
    expect(() => readLangGraphDotenv(project(), "plain.env")).toThrow("langgraph.json env file plain.env does not exist.");
  });
});
