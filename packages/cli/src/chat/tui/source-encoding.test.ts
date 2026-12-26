import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The chat surface is made of glyphs: `❯` in the composer, `▍` for the caret, `✓` and `✗` before a step,
 * `—` and `·` all over the copy, and box-drawing rules around every card. A tool that rewrites one of
 * these files through a non-UTF-8 codec flattens every one of them — and it does it SILENTLY, because
 * the mangled bytes still parse as TypeScript. It landed once (commit 30709fb6 turned 233 lines across
 * `App.test.tsx` and `components/Composer.test.tsx` into lone `0x9d` bytes and bare `?`), and the
 * damage was invisible until the assertions themselves started comparing against replacement
 * characters — a test suite that had stopped checking the glyphs it was written to check.
 *
 * So the tree states the invariant itself: every source file under `src/chat` decodes as strict UTF-8
 * and carries no C1 control character. Both halves matter — `0x9d` alone is invalid UTF-8, but
 * re-encoding it lands on U+009D, which is valid UTF-8 and just as wrong.
 */
const CHAT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md"]);

function sourceFiles(dir: string): readonly string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (SOURCE_EXTENSIONS.has(path.extname(entry))) {
      out.push(full);
    }
  }
  return out;
}

/** The offending byte offsets, so a failure names the damage instead of just asserting a count. */
function invalidUtf8Offset(bytes: Buffer): number | undefined {
  const strict = new TextDecoder("utf-8", { fatal: true });
  try {
    strict.decode(bytes);
    return undefined;
  } catch {
    // Narrow to the first bad byte by decoding growing prefixes — only runs on a failing file.
    for (let i = 1; i <= bytes.length; i += 1) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, i));
      } catch {
        const stillBadAtEnd = i === bytes.length;
        if (stillBadAtEnd || !isTruncatedSequence(bytes, i)) {
          return i - 1;
        }
      }
    }
    return 0;
  }
}

/** A prefix can fail merely by cutting a multi-byte sequence in half; that is not damage. */
function isTruncatedSequence(bytes: Buffer, end: number): boolean {
  for (let back = 1; back <= 3 && end - back >= 0; back += 1) {
    const lead = bytes[end - back]!;
    if (lead >= 0xc2) {
      const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
      return back < needed;
    }
  }
  return false;
}

describe("chat source encoding", () => {
  const files = sourceFiles(CHAT_ROOT);

  it("finds the chat sources to check", () => {
    expect(files.length).toBeGreaterThan(200);
  });

  it("every chat source is strict UTF-8", () => {
    const broken = files
      .map((file) => ({ file, at: invalidUtf8Offset(readFileSync(file)) }))
      .filter((row) => row.at !== undefined)
      .map((row) => `${path.relative(CHAT_ROOT, row.file)} (first bad byte at offset ${row.at})`);
    expect(broken).toEqual([]);
  });

  it("no chat source carries a C1 control character", () => {
    const broken: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf-8");
      const index = [...text].findIndex((ch) => {
        const code = ch.codePointAt(0)!;
        return code >= 0x80 && code <= 0x9f;
      });
      if (index >= 0) {
        broken.push(`${path.relative(CHAT_ROOT, file)} (U+${text.codePointAt(index)!.toString(16).padStart(4, "0").toUpperCase()})`);
      }
    }
    expect(broken).toEqual([]);
  });
});
