/** What one prose passage carries over from the one before it. */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { chunkProseDocument } from "./chunk.js";
import { estimateTokens } from "./chunk-text.js";
import { ingestMultimodalSource } from "../multimodal/pipeline.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { DEFAULT_OVERLAP_TOKENS, type MemoryChunk, type MemoryChunkOptions } from "./types.js";

const chunks = (text: string, options?: MemoryChunkOptions): MemoryChunk[] =>
  chunkProseDocument(
    {
      id: "d",
      text,
      binding: { scope: "workspace", workspaceId: "w" },
      provenance: { sourceUri: "u", channel: "paste", actor: "a" },
    },
    options,
  );
const length = (passages: readonly { readonly text: string }[]): number =>
  passages.reduce((total, passage) => total + passage.text.length, 0);
const repeated = (make: (index: number) => string, characters = 60_000): string => {
  let text = "";
  for (let index = 0; text.length < characters; index += 1) text += make(index);
  return text;
};
/** The passage up to the first blank line: what was carried over, when the source has none. */
const carried = (passage: MemoryChunk): string =>
  passage.text.slice(0, passage.text.indexOf("\n\n"));
const HALF_CHARACTER = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const family = "\u{1F469}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";

describe("text without sentences", () => {
  const oneLine: Record<string, string> = {
    "one-line JSON": `[${repeated((index) => `{"id":${index},"name":"alpha bravo ${index}","ok":true},`)}]`,
    "words without marks": repeated((index) => `alpha bravo charlie ${index} delta echo `),
    "code without spaces": repeated((index) => `function f${index}(a,b){return a[${index}]+b};`),
    "code with dots": repeated(
      (index) =>
        `a.b${index}(function(c,d){for(var e=0,f=[${Array(60).fill(index)}];e<${index};e++)c[e]=d[f]});`,
    ),
    Chinese: repeated((index) => `我们昨天在会议上讨论了第${index}个计划，大家都同意下个月开始。`),
    Thai: repeated((index) => `เมื่อวานนี้เราได้พูดคุยเกี่ยวกับแผนที่ ${index} ในที่ประชุม `),
    emoji: repeated(() => `${family}\u{1F44D}\u{1F3FD}e\u0301\u{1F1EE}\u{1F1F3}`),
  };
  it.each(Object.entries(oneLine))("carries no more than the overlap: %s", (_name, text) => {
    const passages = chunks(text);
    expect(passages.length).toBeGreaterThan(10);
    for (const passage of passages.slice(1)) {
      expect(estimateTokens(carried(passage))).toBeGreaterThan(0);
      expect(estimateTokens(carried(passage))).toBeLessThanOrEqual(DEFAULT_OVERLAP_TOKENS);
    }
    expect(length(passages)).toBeLessThan(text.length * 1.4);
  });

  it("does not let a list or a table grow from passage to passage", () => {
    const list = repeated((index) => `- item ${index} alpha bravo charlie delta\n\n`);
    expect(length(chunks(list))).toBeLessThan(list.length * 1.3);
    const table = repeated((index) => `| ${index} | alpha | bravo |\n`);
    expect(length(chunks(table))).toBeLessThan(table.length * 1.3);
  });

  it("carries exactly what was asked for", () => {
    const text = repeated((index) => `alpha bravo ${index} `, 20_000);
    for (const overlapTokens of [1, 8, 100]) {
      const most = Math.max(
        ...chunks(text, { overlapTokens })
          .slice(1)
          .map((passage) => estimateTokens(carried(passage))),
      );
      expect(most).toBeLessThanOrEqual(overlapTokens);
      expect(most).toBeGreaterThan(overlapTokens / 2);
    }
    expect(length(chunks(text, { overlapTokens: 0 }))).toBeLessThanOrEqual(text.length);
  });

  it("starts what it carries at a word or after a comma", () => {
    for (const passage of chunks(oneLine["words without marks"]!).slice(1))
      expect(carried(passage)).toMatch(/^(alpha|bravo|charlie|\d+|delta|echo) /);
    const values = `[${repeated((index) => `"value-${index}",`, 20_000)}]`;
    for (const passage of chunks(values).slice(1))
      expect(carried(passage)).toMatch(/^"value-\d+",/);
  });

  it("never cuts inside a character, neither the text it carries nor a passage", () => {
    const whole = [family, "\u{1F44D}\u{1F3FD}", "e\u0301", "\u{1F1EE}\u{1F1F3}", "\u{1F600}"];
    const segments = new Intl.Segmenter("en", { granularity: "grapheme" });
    for (const character of whole) {
      for (const shift of ["", "x", "xy", "xyz"]) {
        const passages = chunks(shift + character.repeat(Math.ceil(8_000 / character.length)));
        expect(passages.length).toBeGreaterThan(1);
        for (const passage of passages) {
          expect(passage.text).not.toMatch(HALF_CHARACTER);
          for (const { segment } of segments.segment(passage.text.replace(/\s/g, "")))
            expect(["x", character]).toContain(segment.replace(/^[xyz]$/, "x"));
        }
      }
    }
  });

  it("keeps all of the text when one character is longer than a passage", () => {
    const text = `a${"\u0301".repeat(5_000)} end`;
    expect(length(chunks(text))).toBeGreaterThanOrEqual(5_000);
  });

  it("takes no longer for a wide gap, which costs no tokens, than for other text", () => {
    const gap = " ".repeat(100_000);
    const text = `${"alpha ".repeat(150)}${gap}${"bravo ".repeat(20)}\n\n${"charlie ".repeat(200)}`;
    const row = `${"| alpha".padEnd(4_000)}${"| bravo".padEnd(4_000)}\n`;
    const started = performance.now();
    const passages = chunks(text);
    const table = chunks(row.repeat(50));
    // About 30 ms. Counting the rest again for each space of the gap takes 20 seconds.
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(carried(passages[1]!)).toBe(`${"alpha ".repeat(12)}${gap}${"bravo ".repeat(20).trim()}`);
    expect(length(table)).toBeLessThan(row.length * 50 * 1.3);
  }, 60_000);

  it("is stored about once when a file on one line is uploaded", async () => {
    const store = new InMemoryMemoryStore();
    const text = oneLine["one-line JSON"]!;
    await ingestMultimodalSource(
      { uri: "upload://x", filename: "x.json.txt", bytes: new TextEncoder().encode(text) },
      { id: "upload", binding: { scope: "workspace", workspaceId: "w" }, actor: "a" },
      { store },
    );
    expect(
      (await store.list()).reduce((total, record) => total + record.content.length, 0),
    ).toBeLessThan(text.length * 1.4);
  });
});

describe("ordinary text", () => {
  // The digests are those of the published 1.9.0. A change here stores every document again when it is next ingested.
  const digest = (text: string, options?: MemoryChunkOptions): string =>
    createHash("sha256")
      .update(JSON.stringify(chunks(text, options)))
      .digest("hex")
      .slice(0, 16);
  const sentence = (index: number): string =>
    `On day ${index} the night shift filed the invoice, called the customer twice, wrote down what was agreed about the late delivery, and left the note on the desk of the manager who had asked for it.`;
  it("gives the passages 1.9.0 gave, a sentence longer than the overlap included", () => {
    expect(estimateTokens(sentence(1))).toBeGreaterThan(DEFAULT_OVERLAP_TOKENS);
    const long = Array.from({ length: 60 }, (_, index) => sentence(index)).join(" ");
    const paragraphs = Array.from(
      { length: 60 },
      (_, index) => `${sentence(index)} It rained. Who called? "Nobody."`,
    ).join("\n\n");
    const page = Array.from(
      { length: 20 },
      (_, index) =>
        `# Part ${index}\n\n${paragraphs.slice(index * 900, index * 900 + 2_500)}\n\nWhat is left:\n\n- the note\n- the invoice of day ${index}\n\nसब ठीक है. ${sentence(index)}`,
    ).join("\n\n");
    expect(chunks(long)[1]!.text.startsWith("On day")).toBe(true);
    expect([long, paragraphs, page].map(digest)).toEqual([
      "a46e6199d32811c8",
      "6b229f5dd01cb810",
      "ed402535bcdf8e6f",
    ]);
  });

  it("gives the passages 1.9.0 gave when a sentence holds a long link or the overlap is less than a word", () => {
    const page =
      "../operations/store-and-snapshot-release-notes.md#what-has-changed-since-the-last-release-and-what-you-need-to-do-before-the-next-update-of-the-store";
    const permalink =
      "https://github.com/acme/widgets/blob/3f1c9a7be2d04856a1c7f90b3e5d8246cc10ab97/packages/memory/documentation/how-to/restore-a-store-from-a-snapshot-without-losing-the-log#what-the-restore-entry-keeps-and-what-it-does-not-keep";
    const links = Array.from(
      { length: 60 },
      (_, index) =>
        `On day ${index} the team read [the release notes](${page}) again and wrote down what has to change.`,
    ).join("\n\n");
    const ends = Array.from(
      { length: 60 },
      (_, index) => `On day ${index} the team wrote down what has to change at ${permalink}.`,
    ).join("\n\n");
    expect([links, ends].map((text) => digest(text))).toEqual([
      "efb4cb93727d622a",
      "0fc9205cbacfe980",
    ]);
    const long = Array.from({ length: 60 }, (_, index) => sentence(index)).join(" ");
    for (const overlapTokens of [1, 2, 3])
      expect(digest(long, { overlapTokens })).toBe("a46e6199d32811c8");
  });
});
