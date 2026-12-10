import { describe, expect, it } from "vitest";

import { containsGuessLicence } from "./eval/abstention-contract.js";
import { CITED_RECHECK_PROMPT, citedRecheck, parseCitedRecheck } from "./memory-cited-recheck.js";

const MEMORIES = [
  "Memories, oldest first:",
  "(5:08 pm on 15 June, 2023) Tim: Last night I joined a fantasy literature forum and had a great talk about my fave books.",
  "(5:34 pm on 6 December, 2023) Tim: Joined a travel club and, like I said, working on studies."
].join("\n");

describe("cited recheck", () => {
  it("gives no licence to guess", () => {
    expect(containsGuessLicence(CITED_RECHECK_PROMPT)).toBeUndefined();
  });

  it("accepts an answer only when every quote is in the memories", () => {
    const ok = parseCitedRecheck("<quote>I joined a fantasy literature forum</quote>\nAnswer: a fantasy literature forum", MEMORIES);
    expect(ok.answer).toBe("a fantasy literature forum");
    const invented = parseCitedRecheck("<quote>I joined a chess forum</quote>\nAnswer: a chess forum", MEMORIES);
    expect(invented).toMatchObject({ kept: "quote-not-in-context" });
    expect(invented.answer).toBeUndefined();
  });

  it("keeps the refusal on NONE, on a missing quote and on a missing answer line", () => {
    expect(parseCitedRecheck("NONE", MEMORIES).kept).toBe("none");
    expect(parseCitedRecheck("Answer: a fantasy literature forum", MEMORIES).kept).toBe("no-quote");
    expect(parseCitedRecheck("<quote>Joined a travel club</quote>", MEMORIES).kept).toBe("no-answer-line");
  });

  it("matches quotes across whitespace and case differences but not across words", () => {
    expect(parseCitedRecheck("<quote>joined a  FANTASY literature\nforum</quote>\nAnswer: fantasy literature forum", MEMORIES).answer).toBe("fantasy literature forum");
    expect(parseCitedRecheck("<quote>joined a fantasy forum</quote>\nAnswer: x", MEMORIES).kept).toBe("quote-not-in-context");
  });

  it("keeps the refusal when the model call fails", async () => {
    const failing = { complete: async () => { throw new Error("429"); } };
    expect(await citedRecheck(failing, { question: "q", memories: MEMORIES })).toMatchObject({ kept: "error" });
  });
});

/**
 * ONE MEMORY PER QUOTE (quality profile, packet P3).
 *
 * The recheck may overturn a refusal only with words that are already in ONE memory the answerer was
 * given. Matching a quote against the whole memories block flattened into a single string let a quote
 * exist only by joining the end of one memory to the start of the next: two true memories, one false
 * statement. These cases pin that a splice, and a quote from a record that was never in the pack, both
 * leave the refusal standing, while a reply that quotes two DIFFERENT memories (multi-hop evidence) is
 * still accepted.
 */
const SPLICE_PACK = [
  "Memories:",
  "Tim: Next summer I really want to visit",
  "Tokyo is where my cousin moved, and I have no plans to go there.",
  "Tim: I booked a week in Lisbon for July."
];
const SPLICE_BLOCK = SPLICE_PACK.join("\n");
const SPLICED = "<quote>I really want to visit Tokyo</quote>\nAnswer: Tokyo";

describe("cited recheck — one memory per quote", () => {
  it("a quote spliced across two memories leaves the refusal standing (one memory per line)", () => {
    const spliced = parseCitedRecheck(SPLICED, SPLICE_BLOCK);
    expect(spliced).toMatchObject({ kept: "quote-not-in-context" });
    expect(spliced.answer).toBeUndefined();
  });

  it("a quote spliced across two memories leaves the refusal standing (one memory per element)", () => {
    const spliced = parseCitedRecheck(SPLICED, SPLICE_PACK);
    expect(spliced).toMatchObject({ kept: "quote-not-in-context" });
    expect(spliced.answer).toBeUndefined();
  });

  it("a quote taken from a record outside the pack leaves the refusal standing", () => {
    // A real record of the same user, retrieved for nothing in this pack: the answerer never saw it.
    const outside = "Tim: My cousin sent me a plane ticket to Tokyo for next summer.";
    const reply = `<quote>My cousin sent me a plane ticket to Tokyo</quote>\nAnswer: Tokyo`;
    expect(parseCitedRecheck(reply, SPLICE_BLOCK)).toMatchObject({ kept: "quote-not-in-context" });
    expect(parseCitedRecheck(reply, SPLICE_PACK)).toMatchObject({ kept: "quote-not-in-context" });
    expect(parseCitedRecheck(reply, [...SPLICE_PACK, outside]).answer).toBe("Tokyo");
  });

  it("two quotes from two DIFFERENT memories are still accepted", () => {
    const reply =
      "<quote>I joined a fantasy literature forum</quote>\n<quote>Joined a travel club</quote>\nAnswer: a fantasy literature forum and a travel club";
    expect(parseCitedRecheck(reply, MEMORIES).answer).toBe("a fantasy literature forum and a travel club");
    expect(parseCitedRecheck(reply, MEMORIES.split("\n")).answer).toBe("a fantasy literature forum and a travel club");
  });

  it("the element form keeps a multi-line memory whole; the line form errs to the refusal", () => {
    const note = "Tim: the ferry leaves at nine\nand docks in Hydra by noon";
    const reply = "<quote>the ferry leaves at nine and docks in Hydra</quote>\nAnswer: Hydra";
    expect(parseCitedRecheck(reply, ["Memories:", note]).answer).toBe("Hydra");
    // The line form cannot know where a multi-line memory ends, so it treats each line as one memory:
    // the conservative direction, the refusal stands.
    expect(parseCitedRecheck(reply, `Memories:\n${note}`)).toMatchObject({ kept: "quote-not-in-context" });
  });

  it("asks the model the same prompt for the element form as for the line form", async () => {
    const prompts: string[] = [];
    const model = {
      complete: async (input: { readonly system?: string; readonly prompt: string }) => {
        prompts.push(input.prompt);
        return "NONE";
      }
    };
    await citedRecheck(model, { question: "Where does Tim want to go?", memories: SPLICE_BLOCK });
    await citedRecheck(model, { question: "Where does Tim want to go?", memories: SPLICE_PACK });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toBe(`${CITED_RECHECK_PROMPT}\n${SPLICE_BLOCK}\n\nQuestion: Where does Tim want to go?\n`);
    expect(prompts[1]).toBe(prompts[0]);
  });

  it("a spliced quote returned by the model leaves the refusal standing end to end", async () => {
    const model = { complete: async () => SPLICED };
    const result = await citedRecheck(model, { question: "Where does Tim want to go?", memories: SPLICE_BLOCK });
    expect(result).toMatchObject({ kept: "quote-not-in-context" });
    expect(result.answer).toBeUndefined();
  });
});
