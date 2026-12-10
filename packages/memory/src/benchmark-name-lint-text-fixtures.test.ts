import { describe, expect, it } from "vitest";
import { checkFile, scanContent, sha256Hex } from "./benchmark-name-lint.test-support.js";

// Text-kind fixtures (.jsonl, .ndjson, .yaml, .yml, .md, .txt, .csv) are read with JSON escapes decoded (twice for text
// files), .jsonl and .ndjson line by line as JSON, and a TypeScript string that holds escaped JSON is decoded once more, so
// "\n" before a name does not glue to it.
// Names are invented.

const hard = new Set([sha256Hex("mirabel"), sha256Hex("zorvex quillan")]);
const soft = new Set<string>();
const hardIn = (path: string, bytes: string): number => {
  const verdict = checkFile(path, bytes, hard, soft, new Map());
  return verdict.failure === undefined ? 0 : Number(/: (\d+) denylisted/u.exec(verdict.failure)?.[1]);
};

describe("speaker-name lint on text fixtures and escaped JSON", () => {
  it("reads a .jsonl fixture line by line as JSON", () => {
    expect(hardIn("packages/memory/src/eval/testdata/turns.jsonl", '{"text":"Q: where?\\nMirabel: hi"}\n')).toBe(1);
    expect(hardIn("packages/memory/src/eval/testdata/keys.jsonl", '{"id":1}\n{"Mirabel":"went to the market"}\n')).toBe(1);
  });

  it("reads an .ndjson fixture as JSON lines and decodes double-escaped tool-call arguments", () => {
    const line = '{"arguments":"{\\"text\\":\\"Q:\\\\nMirabel\\"}"}\n';
    expect(hardIn("packages/memory/src/eval/testdata/calls.ndjson", line)).toBe(1);
    expect(hardIn("packages/memory/fixtures/calls.txt", line)).toBe(1);
  });

  it("falls back to text for a .jsonl line that is not JSON", () => {
    expect(hardIn("packages/memory/src/eval/testdata/mixed.jsonl", '{"id":1}\nnot json: Q:\\nMirabel\n')).toBe(1);
  });

  it("decodes JSON escapes in YAML, Markdown, text and CSV fixtures", () => {
    expect(hardIn("packages/memory/fixtures/turns.yaml", 'text: "Q:\\nMirabel"\n')).toBe(1);
    expect(hardIn("packages/memory/fixtures/turns.yml", 'text: "Q:\\tZorvex\\u0020Quillan"\n')).toBe(1);
    expect(hardIn("packages/memory/fixtures/notes.md", "Q:\\nMirabel asks\n")).toBe(1);
    expect(hardIn("packages/memory/fixtures/notes.txt", "Q:\\r\\nMirabel\n")).toBe(1);
    expect(hardIn("packages/memory/fixtures/turns.csv", 'id,text\n1,"Q:\\\\\\nMirabel"\n')).toBe(1);
  });

  it("does not count a name twice when the decoded copy matches the raw text", () => {
    expect(hardIn("packages/memory/fixtures/notes.txt", "Mirabel went to the market\n")).toBe(1);
    expect(hardIn("packages/memory/fixtures/notes.txt", "Mirabel said\\nMirabel left\n")).toBe(2);
  });

  it("decodes double-escaped JSON inside a TypeScript string", () => {
    expect(scanContent("const line = '{\"text\":\"Q:\\\\nMirabel\"}';", hard, soft).hard).toBe(1);
    expect(hardIn("packages/memory/src/x.test.ts", "const line = '{\"text\":\"Q:\\\\nMirabel\"}';")).toBe(1);
  });
});
