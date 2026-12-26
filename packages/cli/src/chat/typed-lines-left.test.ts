import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileComposerDraftStore, tuiComposerDraftFilePath } from "./tui/composer-draft-store.js";
import {
  typedLinesLeft,
  typedWordsLeftFields,
  typedWordsLeftParts,
  unsentMessagesOf,
} from "./typed-lines-left.js";

const TYPED = "the blue pangolin sleeps in bay twelve";
let home = "",
  file = "";
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-typed-lines-"));
  file = path.join(home, "chat-input-history.jsonl");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const type = (...lines: string[]): void =>
  writeFileSync(file, lines.map((text) => `${JSON.stringify({ text })}\n`).join(""));
const left = (...erased: string[]) => typedLinesLeft(erased, { OMEGA_HOME: home });
const key = (body: string): string => ["sk", "proj", body.repeat(12)].join("-");

describe("the lines of the prompt history that hold erased text", () => {
  it("are the text itself, a line that goes on, and a part of it, but no short word", () => {
    type(TYPED, `/remember ${TYPED}, please`, "sleeps in bay twelve", "the", "something else");
    expect(left(TYPED)).toEqual({ count: 3, file });
    expect(left(`They asked: ${TYPED}; noted`)).toEqual({ count: 2, file });
    expect(left("the", "")).toEqual({ count: 0, file });
  });

  it("are found with a secret in them, and not because both have some secret", () => {
    type(`open bay twelve with ${key("a1B2")} now`, key("c3D4"), `use ${key("c3D4")}`);
    expect(left(`open bay twelve with ${key("a1B2")} now`)).toEqual({ count: 1, file });
    expect(left("open bay twelve with [redacted] now")).toEqual({ count: 1, file });
    expect(left(key("a1B2"), `use ${key("a1B2")}`)).toEqual({ count: 0, file });
  });

  it("answers soon for many texts and lines, and for one letter again and again", () => {
    type(
      ...Array.from(
        { length: 1000 },
        (_, at) => `${TYPED} line ${at} ${"other words ".repeat(99)}`,
      ),
    );
    const texts = Array.from(
      { length: 5000 },
      (_, at) => `${TYPED} saved ${at} ${"words ".repeat(50)}`,
    );
    expect(left(...texts)).toMatchObject({ count: 0 });
    type(...Array.from({ length: 1000 }, (_, at) => "a".repeat(3000 + at)));
    const start = performance.now();
    expect(left("a".repeat(2_000_000))).toEqual({ count: 1000, file });
    expect(left(`${"a".repeat(2_000_000)}b`, "b".repeat(9))).toEqual({ count: 1000, file });
    type(...Array.from({ length: 1000 }, (_, at) => `${"a".repeat(3000 + at)}b${at}`));
    expect(left("a".repeat(2_000_000))).toEqual({ count: 0, file, isCut: true });
    expect(performance.now() - start).toBeLessThan(20_000);
  }, 60_000);

  it("are looked for in every line, also in one that the chat does not offer any more", () => {
    const others = Array.from({ length: 1063 }, (_, at) => `another line ${at}`);
    type(TYPED, ...others);
    expect(left(TYPED)).toEqual({ count: 1, file });
    type(`${TYPED} ${"and a very long rest ".repeat(4000)}`);
    expect(left(TYPED)).toEqual({ count: 1, file });
  });

  it.each(['{"text":"the blue pango', "[]", '{"at":"2026-01-02"}'])(
    "says so for the line %s, which can hold anything",
    (line) => {
      type(TYPED);
      writeFileSync(file, `${line}\n`, { flag: "a" });
      const damaged = { file, unread: "damaged line", damaged: [2] };
      expect(left(TYPED)).toEqual({ count: 1, ...damaged });
      expect(left("some other erased text")).toEqual({ count: 0, ...damaged });
      const lines = left("some other erased text");
      const words = { lines, unclear: 0, unsent: [] };
      expect(typedWordsLeftParts(words, (name) => name)).toEqual([
        `any typed prompts in line 2 of ${file}, which is damaged and can be deleted there`,
      ]);
      expect(typedWordsLeftFields(words)).toEqual({
        promptsLeftIn: file,
        promptsUnread: "damaged line",
        promptsDamagedLines: [2],
      });
    },
  );

  it("does not name a message that was sent or cleared", () => {
    const env = { OMEGA_HOME: home },
      drafts = fileComposerDraftStore(env);
    for (const [name, text] of [
      ["s1", "not sent"],
      ["s2", " "],
      ["s3", ""],
    ] as const)
      drafts.save(name, { text, pastes: [] });
    drafts.save("s4", { text: "", pastes: [{ placeholder: "[Pasted]", payload: "a paste" }] });
    writeFileSync(tuiComposerDraftFilePath("s5", env), "{");
    const names = ["s1", "s2", "s3", "s4", "s5", "s6", "s1"];
    expect(unsentMessagesOf(names, env)).toEqual(
      ["s1", "s4", "s5"].map((name) => tuiComposerDraftFilePath(name, env)),
    );
  });

  it("says so for a file that cannot be read", () => {
    expect(left(TYPED)).toEqual({ count: 0, file });
    mkdirSync(file);
    const lines = left(TYPED);
    expect(lines).toEqual({ count: 0, file, unread: "not a file" });
    const words = { lines, unclear: 0, unsent: [] };
    expect(typedWordsLeftParts(words, (name) => name)).toEqual([
      `any typed prompts in ${file}, which cannot be read (not a file)`,
    ]);
    expect(typedWordsLeftFields(words)).toEqual({
      promptsLeftIn: file,
      promptsUnread: "not a file",
    });
    expect(typedWordsLeftFields({ lines: { count: 0, file }, unclear: 0, unsent: [] })).toEqual({});
  });
});
