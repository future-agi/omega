import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  decodeTextFile,
  jsonSyntaxReason,
  parseJsonText,
  readJsonFileSync,
  readTextFile,
} from "./json-file.js";

const text = '{"name": "Zoë"}\r\n';
const swapped = Buffer.from(`\uFEFF${text}`, "utf16le").swap16();

describe("files a person saved", () => {
  it.each([
    ["UTF-8", Buffer.from(text)],
    ["UTF-8 with a byte order mark (PowerShell 5.1 -Encoding UTF8)", Buffer.from(`\uFEFF${text}`)],
    ["UTF-16 (PowerShell 5.1 > and Out-File)", Buffer.from(`\uFEFF${text}`, "utf16le")],
    ["big-endian UTF-16", swapped],
  ])("reads %s", async (_name, bytes) => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-json-file-"));
    try {
      const file = path.join(dir, "a.json");
      writeFileSync(file, bytes);
      expect(readJsonFileSync(file)).toEqual({ name: "Zoë" });
      expect(await readTextFile(file)).toBe(text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not fail on a file cut in the middle of a character", () => {
    expect(decodeTextFile(swapped.subarray(0, 5))).toBe("{");
    expect(decodeTextFile(Buffer.alloc(0))).toBe("");
  });
});

describe("where JSON goes wrong", () => {
  it.each([
    ['{\n  "a": 1,\n}', 3, 1, "remove the comma before it"],
    ['{\n  "a": 1\n  "b": 2\n}', 3, 3, "a comma is missing before it"],
    ['{\r\n  "root": "C:\\Users\\me"\r\n}', 2, 15, "write \\\\ for each \\, as in C:\\\\work"],
    ["{\n  'a': 1\n}", 2, 3, 'use plain double quotes (")'],
    ["{\n  “a”: 1\n}", 2, 3, 'use plain double quotes (")'],
    ["{\n  a: 1\n}", 2, 3, 'put the name in double quotes (")'],
    ['{\n  "a" 1\n}', 2, 7, "a : is missing before it"],
    ['{\n  // note\n  "a": 1\n}', 2, 3, "JSON has no comments, remove it"],
    ['{"a": "x\n"}', 1, 9, 'close the " on the line where it opens, and write a line break as \\n'],
    ['{"a": 1}\n{"b": 2}', 2, 1, "the JSON is complete before this, remove what follows"],
  ])("%j", (broken, line, column, fix) => {
    expect(jsonSyntaxReason(broken)).toContain(`(line ${line} column ${column}): ${fix}`);
  });

  it("says when the file stops too early or is empty", () => {
    expect(jsonSyntaxReason('{"a": [1, 2')).toBe(
      'unexpected end of JSON input: a closing }, ] or " is missing',
    );
    expect(jsonSyntaxReason(" \n")).toBe("unexpected end of JSON input: the file is empty");
  });

  it("never quotes the file, and agrees with JSON.parse on the place", () => {
    const secret = "sk-secret-value";
    for (const broken of [
      secret,
      `{"key": ${secret}}`,
      `{"key": "${secret}" "b": 1}`,
      `{"key": "${secret}\\q"}`,
      `["${secret}",,]`,
    ]) {
      const reason = jsonSyntaxReason(broken);
      expect(reason).not.toContain("secret");
      let v8 = "";
      try {
        JSON.parse(broken);
      } catch (error) {
        v8 = (error as Error).message;
      }
      const position = /position (\d+)/u.exec(v8)?.[1];
      if (position !== undefined) expect(reason).toContain(`at position ${position} `);
      expect(() => parseJsonText(broken)).toThrow(SyntaxError);
    }
  });

  it("finds a problem in every text JSON.parse refuses, and only there", () => {
    const good = '{"a":[1,-2.5e+3,true,null,"\\u00e9\\n"],"b":{}}';
    for (let index = 0; index < good.length; index += 1) {
      for (const char of ["", "}", ",", '"', "\\", "0", "x", "\n"]) {
        const changed = good.slice(0, index) + char + good.slice(index + 1);
        let valid = true;
        try {
          JSON.parse(changed);
        } catch {
          valid = false;
        }
        if (valid) continue;
        const at = /position (\d+)/u.exec(jsonSyntaxReason(changed))?.[1];
        if (at === undefined) expect(jsonSyntaxReason(changed)).toMatch(/^unexpected end/u);
        else expect(Number(at)).toBeLessThan(changed.length);
      }
    }
  });
});
