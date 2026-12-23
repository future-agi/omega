import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readForeignSources } from "./foreign-sources.js";
import { readManifestEnv } from "./env.js";
import { discoverStudioProject } from "./manifest.js";
import { readProjectJson } from "./project-text.js";
import { jsonParseReason } from "./parse-error.js";

const ENCODINGS: ReadonlyArray<readonly [string, (text: string) => Buffer]> = [
  ["UTF-8 with a byte order mark", (text) => Buffer.from(`\uFEFF${text}`)],
  ["UTF-16LE, as PowerShell's > writes it", (text) => Buffer.from(`\uFEFF${text}`, "utf16le")],
  ["UTF-16BE", (text) => Buffer.from(`\uFEFF${text}`, "utf16le").swap16()],
];

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-project-text-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("project files in the encodings Windows writes", () => {
  it.each(ENCODINGS)("opens omega.studio.json saved as %s", (_name, encode) => {
    writeFileSync(
      path.join(root, "omega.studio.json"),
      encode(JSON.stringify({ name: "Müller", entries: [] })),
    );
    expect(discoverStudioProject(root).name).toBe("Müller");
  });

  it.each(ENCODINGS)("opens langgraph.json saved as %s", (_name, encode) => {
    writeFileSync(
      path.join(root, "langgraph.json"),
      encode(JSON.stringify({ dependencies: ["."], graphs: { g: "./agent.py:graph" } })),
    );
    expect(
      readForeignSources(path.join(root, "langgraph.json")).graphs.map((graph) => graph.id),
    ).toEqual(["g"]);
  });

  it.each(ENCODINGS)("reads the env file of a project saved as %s", (_name, encode) => {
    writeFileSync(path.join(root, ".env"), encode("FIRST=1\r\nSECOND=two\r\n"));
    expect(readManifestEnv("./.env", root)).toEqual({ FIRST: "1", SECOND: "two" });
  });
});

describe("the place of a JSON error", () => {
  const reason = (text: string): string => {
    writeFileSync(path.join(root, "x.json"), text);
    try {
      readProjectJson(path.join(root, "x.json"));
    } catch (error) {
      return jsonParseReason(error);
    }
    return "valid";
  };

  it.each([
    ['{\n  "a": [1, 2, ]\n}', "JSON Unexpected character at line 2 column 15"],
    ["{\n  \"a\": 'b'\n}", "JSON Unexpected character at line 2 column 8"],
    ['{\n  "a": tru\n}', "JSON Unexpected character at line 2 column 11"],
    ["# notes\n{}", "JSON Unexpected character at line 1 column 1"],
    ['{\n  "a": 1,\n}', "JSON Expected double-quoted property name at line 3 column 1"],
  ])("%j", (text, expected) => {
    expect(reason(text)).toBe(expected);
  });
});
