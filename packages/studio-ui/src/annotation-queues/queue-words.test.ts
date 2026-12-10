// Plain-words helpers for annotation queue errors and add-run results.
import { describe, expect, it } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { queueErrorWords, skippedWords } from "./queue-words.js";

const BANNED = /\b(now|never|until|yet|always|hosted|protocol)\b|no longer|item id/i;
const fail = (status: number, code: string) => new StudioClientError(status, code, "server text");

describe("queueErrorWords", () => {
  const codes: [number, string][] = [[404, "queue_not_found"], [409, "queue_exists"], [409, "queue_not_empty"], [404, "item_not_found"], [409, "item_reviewed"], [409, "item_claimed"], [400, "invalid_request"], [422, "invalid_request"]];

  it("gives each known code its own plain sentence", () => {
    const sentences = codes.map(([status, code]) => queueErrorWords(fail(status, code)));
    for (const sentence of sentences) { expect(sentence.length).toBeGreaterThan(10); expect(sentence).not.toMatch(BANNED); expect(sentence).not.toContain("server text"); }
    expect(new Set(sentences.slice(0, 7)).size).toBe(7);
  });

  it("says a taken name is taken, and a claimed run is held by someone else", () => {
    expect(queueErrorWords(fail(409, "queue_exists")).toLowerCase()).toContain("name");
    expect(queueErrorWords(fail(409, "item_claimed")).toLowerCase()).toContain("someone else");
  });

  it("says nothing was deleted when a queue still has runs waiting", () => {
    expect(queueErrorWords(fail(409, "queue_not_empty"))).toContain("Nothing was deleted.");
  });

  it("falls back to a plain sentence for unknown codes and non-errors", () => {
    expect(queueErrorWords(fail(500, "boom"))).toMatch(/\S/);
    expect(queueErrorWords(new Error("socket hang up"))).toMatch(/\S/);
    expect(queueErrorWords("odd")).toMatch(/\S/);
    expect(queueErrorWords(undefined)).toMatch(/\S/);
    expect(queueErrorWords(fail(500, "boom"))).not.toMatch(BANNED);
  });

  it("does not read an inherited code", () => {
    const sneaky = Object.create({ code: "queue_exists", status: 409 }) as unknown;
    expect(queueErrorWords(sneaky)).not.toBe(queueErrorWords(fail(409, "queue_exists")));
  });
});

describe("skippedWords", () => {
  it("reports only what was added when nothing was skipped", () => {
    expect(skippedWords([], 2)).toBe("Added 2.");
  });
  it("explains runs already in the queue", () => {
    expect(skippedWords([{ runId: "run_a", reason: "already_queued" }], 2)).toBe("Added 2. 1 skipped: already in the queue.");
  });
  it("explains runs that are not available", () => {
    expect(skippedWords([{ runId: "run_a", reason: "not_found" }], 2)).toBe("Added 2. 1 skipped (not available to you or not found).");
  });
  it("explains a mix of both reasons", () => {
    const text = skippedWords([{ runId: "a", reason: "already_queued" }, { runId: "b", reason: "not_found" }, { runId: "c", reason: "not_found" }], 0);
    expect(text).toContain("Added 0.");
    expect(text).toContain("3 skipped");
    expect(text).toContain("1 already in the queue");
    expect(text).toContain("2 not available to you or not found");
  });
});
