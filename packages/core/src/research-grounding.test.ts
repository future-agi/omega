import { describe, expect, it } from "vitest";
import {
  createFetchLedger, createModelSupportJudge, extractCitations, groundCitations, groundSocietyArtifact,
  lexicalSupport, normalizeCitationUrl, recordingWebFetchPort, researchSkepticInstructions
} from "./research-grounding.js";
import { runWideResearch } from "./harness-os/wide-research/wide-research.js";
import { OMEGA_FAN_OUT_DEFAULT_CONCURRENCY } from "./fan-out-limits.js";
import type { WebFetchPort } from "./web-research.js";
import type { ModelProvider } from "./types.js";

const PAGE = "Qdrant is released under the Apache 2.0 licence. Managed Qdrant Cloud has a free tier of 1 GB and paid clusters from 25 dollars per month.";
const port: WebFetchPort = {
  id: "fake",
  async fetchPage(url) {
    if (url.includes("redirect")) return { url: "https://qdrant.tech/pricing", title: "Pricing", text: PAGE, truncated: false };
    return { url, title: "Qdrant", text: PAGE, truncated: false };
  }
};

describe("citation grounding", () => {
  it("normalises tracking params, www, fragments and trailing punctuation", () => {
    expect(normalizeCitationUrl("https://www.Example.com/a/?utm_source=x#frag).")).toBe("example.com/a");
  });

  it("records pages through the port, including the post-redirect url", async () => {
    const ledger = createFetchLedger();
    const wrapped = recordingWebFetchPort(port, ledger);
    await wrapped.fetchPage("https://qdrant.tech/redirect");
    expect(ledger.has("https://qdrant.tech/redirect")).toBe(true);
    expect(ledger.has("https://www.qdrant.tech/pricing/")).toBe(true);
    expect(ledger.has("https://never.example/x")).toBe(false);
  });

  it("flags a citation to a URL the run never fetched, and counts it as unsupported", async () => {
    const ledger = createFetchLedger();
    await recordingWebFetchPort(port, ledger).fetchPage("https://qdrant.tech/pricing");
    const report = "Qdrant uses the Apache 2.0 licence [https://qdrant.tech/pricing].\nMilvus is Apache 2.0 [https://milvus.io/docs/license].";
    const result = await groundCitations(report, ledger);
    expect(result.summary.citations).toBe(2);
    expect(result.summary.unfetchedUrls).toEqual(["https://milvus.io/docs/license"]);
    expect(result.summary.supportRate).toBe(0.5);
    expect(result.report).toContain("[unfetched source: milvus.io]");
    expect(result.report).toContain("[https://qdrant.tech/pricing]");
    expect(result.report).not.toContain("https://milvus.io");
  });

  it("drops an unfetched citation without leaving empty brackets", async () => {
    const result = await groundCitations("Milvus is Apache 2.0 ([https://milvus.io/x]).", createFetchLedger(), { onUnfetched: "drop" });
    expect(result.report).toBe("Milvus is Apache 2.0.");
  });

  it("keep mode only counts", async () => {
    const text = "Claim [https://a.example/x]";
    expect((await groundCitations(text, createFetchLedger(), { onUnfetched: "keep" })).report).toBe(text);
  });

  it("scores lexical support: right numbers pass, a wrong number does not", () => {
    expect(lexicalSupport("Qdrant Cloud has a free tier of 1 GB and paid clusters from 25 dollars per month", PAGE).verdict).toBe("supported");
    expect(lexicalSupport("Qdrant Cloud paid clusters start at 99 dollars per month with a free tier of 5 GB", PAGE).verdict).not.toBe("supported");
    expect(lexicalSupport("Pinecone offers a serverless tier with unlimited namespaces and gigantic throughput", PAGE).verdict).toBe("unsupported");
  });

  it("word check reads an inflected paraphrase as supported (plural, -ing, -ed forms)", () => {
    const claim = "Qdrant releasing under the Apache 2.0 licences, while Managed Qdrant Clouds offer free tiers of 1 GB and paid cluster priced from 25 dollars per month";
    expect(lexicalSupport(claim, PAGE).verdict).toBe("supported");
  });

  it("an inflected paraphrase grounds as supported with no judge call, and a wrong number still fails", async () => {
    const ledger = createFetchLedger();
    ledger.record("https://qdrant.tech/pricing", PAGE);
    const claim = "Qdrant releasing under the Apache 2.0 licences, while Managed Qdrant Clouds offer free tiers of 1 GB and paid cluster priced from 25 dollars per month";
    const ok = await groundCitations(`${claim} [https://qdrant.tech/pricing]`, ledger);
    expect(ok.citations[0]?.verdict).toBe("supported");
    expect(ok.summary.supportRate).toBe(1);
    expect(ok.summary.judgeCalls).toBe(0);
    const wrong = await groundCitations(`${claim.replace("25 dollars", "99 dollars")} [https://qdrant.tech/pricing]`, ledger);
    expect(wrong.citations[0]?.verdict).not.toBe("supported");
  });

  it("asks the judge only about fetched claims the lexical check did not settle", async () => {
    const ledger = createFetchLedger();
    ledger.record("https://qdrant.tech/pricing", PAGE);
    let asked = 0;
    const result = await groundCitations(
      "Qdrant Cloud paid clusters start at 99 dollars per month [https://qdrant.tech/pricing]\nQdrant is under the Apache 2.0 licence [https://qdrant.tech/pricing]",
      ledger,
      { judge: async () => { asked += 1; return "unsupported"; } }
    );
    expect(asked).toBe(1);
    expect(result.summary.judgeCalls).toBe(1);
    expect(result.summary.supported).toBe(1);
    expect(result.summary.unsupported).toBe(1);
  });

  it("a failing judge keeps the lexical verdict", async () => {
    const ledger = createFetchLedger();
    ledger.record("https://qdrant.tech/pricing", PAGE);
    const result = await groundCitations("Pinecone offers gigantic throughput everywhere [https://qdrant.tech/pricing]", ledger, { judge: async () => { throw new Error("down"); } });
    expect(result.citations[0]?.verdict).toBe("unsupported");
  });

  it("the model judge reads the first word of the reply", async () => {
    const provider = { id: "j", async generate() { return { content: "PARTIAL the year differs" }; } } as unknown as ModelProvider;
    expect(await createModelSupportJudge(provider)("c", "p")).toBe("partial");
  });

  it("the model judge accepts the replies real models give (Yes, No, Supported.)", async () => {
    const reply = (content: string) => ({ id: "j", async generate() { return { content }; } }) as unknown as ModelProvider;
    const judge = (c: string) => createModelSupportJudge(reply(c))("c", "p");
    expect(await judge("Yes. The page says Apache 2.0.")).toBe("supported");
    expect(await judge("Supported.")).toBe("supported");
    expect(await judge("No, the page does not say so.")).toBe("unsupported");
    expect(await judge("Partially, the year differs.")).toBe("partial");
    expect(await judge("Unsupported")).toBe("unsupported");
  });

  it("the judge prompt names the three allowed words in the user turn", async () => {
    let seen = "";
    const provider = { id: "j", async generate(req: { messages: { content: unknown }[] }) { seen = String(req.messages[0]?.content); return { content: "SUPPORTED" }; } } as unknown as ModelProvider;
    await createModelSupportJudge(provider)("c", "p");
    expect(seen).toMatch(/SUPPORTED, PARTIAL or UNSUPPORTED/u);
  });

  it("the unfetched policy edits only the citation span, not the rest of the report", async () => {
    const report = "- top\n  - nested with a .env file and the .ts extension  \n    indented code\n  Milvus is open https://milvus.io/x .\n";
    const result = await groundCitations(report, createFetchLedger(), { onUnfetched: "flag" });
    expect(result.report).toContain("\n  - nested with a .env file and the .ts extension  \n    indented code\n");
    const dropped = await groundCitations(report, createFetchLedger(), { onUnfetched: "drop" });
    expect(dropped.report).toContain("Milvus is open.");
    expect(dropped.report).toContain("a .env file");
  });

  it("a url cited by several items counts once in the sweep's unique urls", async () => {
    const ledger = createFetchLedger();
    const report = await runWideResearch({ items: ["a", "b"], grounding: { ledger }, worker: async () => "Milvus is Apache 2.0 [https://milvus.io/x]" });
    expect(report.citationGrounding?.citations).toBe(2);
    expect(report.citationGrounding?.uniqueUrls).toBe(1);
    expect(report.citationGrounding?.fetchedUrls).toBe(0);
  });

  it("takes the sentence before a trailing url in a long paragraph", () => {
    const filler = "Intro sentence that is quite long and wanders around for a while. ".repeat(8);
    const found = extractCitations(`${filler}Qdrant is Apache 2.0. https://qdrant.tech/pricing`);
    expect(found[0]?.claim).toContain("Qdrant is Apache 2.0");
    expect(found[0]?.claim).not.toContain("wanders");
  });

  it("runWideResearch reports citation numbers and applies the policy per item", async () => {
    const ledger = createFetchLedger();
    const wrapped = recordingWebFetchPort(port, ledger);
    const report = await runWideResearch({
      items: ["qdrant", "milvus"],
      grounding: { ledger },
      worker: async (item) => {
        if (item === "qdrant") {
          await wrapped.fetchPage("https://qdrant.tech/pricing");
          return "Qdrant is under the Apache 2.0 licence [https://qdrant.tech/pricing]";
        }
        return "Milvus is Apache 2.0 [https://milvus.io/docs/license]";
      }
    });
    expect(report.citationGrounding?.citations).toBe(2);
    expect(report.citationGrounding?.unfetchedCitations).toBe(1);
    expect(report.citationGrounding?.supportRate).toBe(0.5);
    expect(report.results[1]?.output).toContain("[unfetched source: milvus.io]");
    expect(report.results[0]?.citationGrounding?.supported).toBe(1);
  });

  it("a sweep without grounding is unchanged", async () => {
    const report = await runWideResearch({ items: [1], worker: async (n) => n });
    expect(report.citationGrounding).toBeUndefined();
  });

  it("groundSocietyArtifact attaches the numbers to a society result", async () => {
    const result = await groundSocietyArtifact({ mergedArtifact: "X [https://a.example/p]", status: "completed" }, createFetchLedger());
    expect(result.citationGrounding.summary.unfetchedCitations).toBe(1);
    expect(result.status).toBe("completed");
  });

  it("the skeptic instructions demand a date and plausibility check against today", () => {
    const text = researchSkepticInstructions("2026-10-08");
    expect(text).toContain("2026-10-08");
    expect(text).toMatch(/Date and fact check/u);
    expect(text).toMatch(/before today's year/u);
  });

  describe("a table row is one claim per cell", () => {
    const LICENCE = "https://qdrant.example/licence";
    const PRICE = "https://qdrant.example/pricing";
    const row = `| Qdrant | Apache 2.0 licence ${LICENCE} | free tier of 1 GB (${PRICE}) |`;

    it("splits a row with a url in several cells into one claim per cell, with the key cell as context", () => {
      const found = extractCitations(`| Product | Licence | Price |\n| --- | --- | --- |\n${row}\n`);
      expect(found.map((item) => item.url)).toEqual([LICENCE, PRICE]);
      expect(found[0]?.claim).toContain("Qdrant");
      expect(found[0]?.claim).toContain("Apache 2.0");
      expect(found[0]?.claim).not.toContain("free tier");
      expect(found[1]?.claim).toContain("Qdrant");
      expect(found[1]?.claim).toContain("free tier of 1 GB");
      expect(found[1]?.claim).not.toContain("Apache");
    });

    it("scores each cell against the page cited in it and reports the column", async () => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant is released under the Apache 2.0 licence.");
      ledger.record(PRICE, "Managed Qdrant Cloud has a free tier of 1 GB.");
      const result = await groundCitations(`${row}\n`, ledger);
      expect(result.citations.map((item) => item.verdict)).toEqual(["supported", "supported"]);
      expect(result.citations.map((item) => item.cell)).toEqual([1, 2]);
      expect(result.summary.supportRate).toBe(1);
    });

    it("lets one cell fail on its own page without dragging the others down", async () => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant is released under the Apache 2.0 licence.");
      ledger.record(PRICE, "An unrelated page about gardening.");
      const result = await groundCitations(`${row}\n`, ledger);
      expect(result.citations.map((item) => item.verdict)).toEqual(["supported", "unsupported"]);
    });

    it("keeps the unfetched policy on the citation span inside the cell", async () => {
      const result = await groundCitations(`${row}\n`, createFetchLedger(), { onUnfetched: "flag" });
      expect(result.report).toBe("| Qdrant | Apache 2.0 licence [unfetched source: qdrant.example] | free tier of 1 GB [unfetched source: qdrant.example] |\n");
    });

    it("reads an escaped pipe as text in the cell, not as a cell boundary", () => {
      const found = extractCitations(`| Qdrant | a \\| b is Apache 2.0 ${LICENCE} |\n`);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ cell: 1 });
      expect(found[0]?.claim).toContain("a b is Apache 2.0");
    });

    it("falls back to the whole row when the cell holds only the url", () => {
      const found = extractCitations(`| Qdrant | Apache 2.0 | ${LICENCE} |\n`);
      expect(found).toHaveLength(1);
      expect(found[0]?.claim).toContain("Qdrant");
      expect(found[0]?.claim).toContain("Apache 2.0");
    });

    it.each([
      ["a [source](url) label", `| Qdrant | Apache 2.0 | [source](${LICENCE}) |\n`],
      ["a [1](url) label", `| Qdrant | Apache 2.0 | [1](${LICENCE}) |\n`],
      ["a [link](url) label", `| Qdrant | Apache 2.0 | [link](${LICENCE}) |\n`],
      ["a 'source: url' cell", `| Qdrant | Apache 2.0 | source: ${LICENCE} |\n`],
      ["a bare <url> cell", `| Qdrant | Apache 2.0 | <${LICENCE}> |\n`]
    ])("judges %s against the whole row", (_name, line) => {
      const found = extractCitations(line);
      expect(found).toHaveLength(1);
      expect(found[0]?.claim).toContain("Qdrant");
      expect(found[0]?.claim).toContain("Apache 2.0");
    });

    it("does not read a Qdrant row with a [source](url) cell as supported by a page that only says open source", async () => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant is an open source vector database.");
      const result = await groundCitations(`| Qdrant | Apache 2.0 | [source](${LICENCE}) |\n`, ledger);
      expect(result.citations[0]?.verdict).not.toBe("supported");
      expect(result.summary.supportRate).toBe(0);
    });

    it("leaves a [source] label out of the row's claim, so the label word is no free hit", async () => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant is an open source vector database.");
      const result = await groundCitations(`| Qdrant | Apache 2.0 | [source](${LICENCE}) |\n`, ledger);
      expect(result.citations[0]?.claim).toBe("Qdrant Apache 2.0");
      expect(result.citations[0]?.verdict).toBe("unsupported");
      expect(result.summary.looseSupportRate).toBe(0);
    });

    it.each([
      ["a [1](url) label", `| Qdrant | Apache licence | [1](${LICENCE}) |\n`],
      ["a [1] url footnote", `| Qdrant | Apache licence | [1] ${LICENCE} |\n`]
    ])("leaves %s out of the row's claim, so the bare number is no free hit", async (_name, line) => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant is distributed under the Apache terms since 2021.");
      const result = await groundCitations(line, ledger);
      expect(result.citations[0]?.claim).toBe("Qdrant Apache licence");
      expect(result.citations[0]?.verdict).toBe("partial");
      expect(result.summary.supportRate).toBe(0);
    });

    it("judges a cell with one fact word outside its link as its own claim, not as the whole row", async () => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant is an open source vector database.");
      const result = await groundCitations(`| Qdrant | open source | Apache [source](${LICENCE}) |\n`, ledger);
      expect(result.citations[0]?.claim).toBe("Qdrant Apache");
      expect(result.citations[0]?.verdict).toBe("partial");
    });

    it("judges a cell that holds only a link with any label, such as [official docs](url), against the row", () => {
      const found = extractCitations(`| Qdrant | Apache 2.0 | [official docs](${LICENCE}) |\n`);
      expect(found).toHaveLength(1);
      expect(found[0]?.claim).toBe("Qdrant Apache 2.0");
    });

    it("keeps link text that states a fact in the row's claim", () => {
      const found = extractCitations(`| Qdrant | Rust | [Apache 2.0](${LICENCE}) |\n`);
      expect(found).toHaveLength(1);
      expect(found[0]?.claim).toBe("Qdrant Rust Apache 2.0");
    });

    it("still judges a cell that carries a fact next to its link on its own", () => {
      const found = extractCitations(`| Qdrant | Apache 2.0 licence [terms](${LICENCE}) |\n`);
      expect(found[0]?.claim).toBe("Qdrant Apache 2.0 licence terms");
    });

    it.each([
      ["a [$25](url) price", `| Qdrant Cloud | [$25](${PRICE}) |\n`, "25"],
      ["a [25%](url) share", `| Qdrant | recall | [25%](${PRICE}) |\n`, "25"],
      ["a [21000](url) count", `| Qdrant | GitHub stars | [21000](${PRICE}) |\n`, "21000"],
      ["a [2021](url) year next to a fact", `| Qdrant | released [2021](${PRICE}) |\n`, "2021"],
      ["a plain [2021] next to a url", `| Qdrant | released [2021] ${PRICE} |\n`, "2021"]
    ])("keeps the number of %s in the claim, since only a footnote number is no fact", (_name, line, number) => {
      const found = extractCitations(line);
      expect(found).toHaveLength(1);
      expect(found[0]?.claim).toContain(number);
    });

    it("does not read a [$25](url) price cell as supported by a page that names the product without the price", async () => {
      const ledger = createFetchLedger();
      ledger.record(PRICE, "Managed Qdrant Cloud has a free tier of 1 GB.");
      const result = await groundCitations(`| Qdrant Cloud | [$25](${PRICE}) |\n`, ledger);
      expect(result.citations[0]?.claim).toBe("Qdrant Cloud $25");
      expect(result.citations[0]?.verdict).toBe("partial");
      expect(result.summary.supportRate).toBe(0);
    });

    it("falls back to the line when every other cell of a url-only row is a label, so the claim is never empty", async () => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant is an open source vector database.");
      const result = await groundCitations(`| Homepage | ${LICENCE} |\n`, ledger);
      expect(result.citations[0]?.claim).toBe("Homepage");
      expect(result.citations[0]?.verdict).toBe("unsupported");
      expect(result.summary.looseSupportRate).toBe(0);
    });

    it.each([
      ["Source", `| Source | ${LICENCE} |\n`, "Qdrant is an open source vector database."],
      ["Homepage", `| Homepage | ${PRICE} |\n`, "The Qdrant homepage links to Qdrant Cloud."]
    ])("reads a %s and url row as unsupported on a page that holds the label word, since a label is no fact", async (label, line, page) => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, page);
      ledger.record(PRICE, page);
      const result = await groundCitations(line, ledger);
      expect(result.citations[0]?.claim).toBe(label);
      expect(result.citations[0]?.verdict).toBe("unsupported");
      expect(result.citations[0]?.overlap).toBe(0);
      expect(result.summary.supportRate).toBe(0);
      expect(result.summary.looseSupportRate).toBe(0);
    });

    it("never asks the judge about a row of a label and a url", async () => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant is an open source vector database.");
      const asked: string[] = [];
      const result = await groundCitations(`| Homepage | ${LICENCE} |\n`, ledger, { judge: async (claim) => { asked.push(claim); return "supported"; } });
      expect(asked).toEqual([]);
      expect(result.summary.judgeCalls).toBe(0);
      expect(result.citations[0]?.verdict).toBe("unsupported");
    });

    it("still asks the judge about a row whose cell holds words in another script", async () => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant распространяется по лицензии Apache 2.0.");
      const asked: string[] = [];
      const result = await groundCitations(`| Лицензия | ${LICENCE} |\n`, ledger, { judge: async (claim) => { asked.push(claim); return "supported"; } });
      expect(asked).toEqual(["Лицензия"]);
      expect(result.citations[0]?.verdict).toBe("supported");
    });

    it("does not count a label in the key cell as a word found on the page", async () => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, "Qdrant is an open source vector database.");
      const result = await groundCitations(`| Source | Apache [source](${LICENCE}) |\n`, ledger);
      expect(result.citations[0]?.claim).toBe("Source Apache");
      expect(result.citations[0]?.verdict).toBe("unsupported");
      expect(result.citations[0]?.overlap).toBe(0);
      expect(result.summary.looseSupportRate).toBe(0);
    });

    it.each([
      ["a page without the word docs", "Qdrant is an open source vector database."],
      ["a page that holds the word docs", "Read the Qdrant docs to get started."]
    ])("reads a See the docs and url row as unsupported on %s and still asks the judge, since a label word is never a hit", async (_name, page) => {
      const ledger = createFetchLedger();
      ledger.record(LICENCE, page);
      const result = await groundCitations(`| See the docs | ${LICENCE} |\n`, ledger);
      expect(result.citations[0]?.claim).toBe("See the docs");
      expect(result.citations[0]?.verdict).toBe("unsupported");
      expect(result.citations[0]?.overlap).toBe(0);
      expect(result.summary.looseSupportRate).toBe(0);
      const asked: string[] = [];
      const judged = await groundCitations(`| See the docs | ${LICENCE} |\n`, ledger, { judge: async (claim) => { asked.push(claim); return "unsupported"; } });
      expect(asked).toEqual(["See the docs"]);
      expect(judged.summary.judgeCalls).toBe(1);
    });

    it.each([
      ["a page with 25 but not the word pricing", "Qdrant Cloud paid clusters start at 25 dollars per month."],
      ["a page with 25 and the word pricing", "Qdrant Cloud pricing: paid clusters start at 25 dollars per month."]
    ])("scores a Pricing and $25 [source](url) cell at half on %s, since the Pricing label still counts but is never a hit", async (_name, page) => {
      const ledger = createFetchLedger();
      ledger.record(PRICE, page);
      const result = await groundCitations(`| Pricing | $25 [source](${PRICE}) |\n`, ledger);
      expect(result.citations[0]?.claim).toBe("Pricing $25");
      expect(result.citations[0]?.overlap).toBe(0.5);
      expect(result.citations[0]?.verdict).toBe("partial");
      expect(result.summary.supportRate).toBe(0);
    });

    it("does not change a bullet or a sentence", () => {
      const found = extractCitations(`- Qdrant is Apache 2.0 ${LICENCE}\nQdrant has a free tier ${PRICE}\n`);
      expect(found.map((item) => item.claim)).toEqual(["- Qdrant is Apache 2.0", "Qdrant has a free tier"]);
    });
  });
});

describe("citation judge calls overlap, bounded by the shared fan-out width", () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const SOURCE = "https://qdrant.tech/pricing";
  // Claims the word check cannot settle, so each one is a judge candidate: "Vendor <n> ships gigantic throughput everywhere".
  const vendor = (n: number) => `Vendor${n} ships gigantic throughput everywhere`;
  const vendorOf = (claim: string) => Number(/Vendor(\d+)/u.exec(claim)?.[1]);

  it(`runs at most ${OMEGA_FAN_OUT_DEFAULT_CONCURRENCY} judge calls at once and puts each verdict on its own citation`, async () => {
    const ledger = createFetchLedger();
    ledger.record(SOURCE, PAGE);
    const claims = Array.from({ length: 10 }, (_, n) => vendor(n));
    let inFlight = 0;
    let peak = 0;
    const result = await groundCitations(claims.map((claim) => `${claim} [${SOURCE}]`).join("\n"), ledger, {
      judge: async (claim) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        const n = vendorOf(claim);
        await sleep((claims.length - n) * 3); // later claims answer first
        inFlight -= 1;
        return n % 2 === 0 ? "supported" : "partial";
      }
    });
    expect(peak).toBe(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY);
    expect(result.summary.judgeCalls).toBe(claims.length);
    expect(result.citations.map((citation) => [vendorOf(citation.claim), citation.verdict, citation.judged])).toEqual(
      claims.map((_, n) => [n, n % 2 === 0 ? "supported" : "partial", true])
    );
    expect(result.summary.supported).toBe(5);
    expect(result.summary.partial).toBe(5);
  });

  it("gives the judge slots to the first eligible citations in document order and counts a failed call as one", async () => {
    const ledger = createFetchLedger();
    ledger.record(SOURCE, PAGE);
    const report = [
      `${vendor(0)} [https://never.example/a]`,
      `Qdrant is released under the Apache 2.0 licence [${SOURCE}]`,
      `${vendor(1)} [${SOURCE}]`,
      `${vendor(2)} [https://never.example/b]`,
      `${vendor(3)} [${SOURCE}]`,
      `${vendor(4)} [${SOURCE}]`,
      `${vendor(5)} [${SOURCE}]`
    ].join("\n");
    const asked: number[] = [];
    const result = await groundCitations(report, ledger, {
      maxJudgeCalls: 3,
      judge: async (claim) => {
        const n = vendorOf(claim);
        asked.push(n);
        await sleep((6 - n) * 3);
        if (n === 1) throw new Error("judge down");
        return "supported";
      }
    });
    expect([...asked].sort()).toEqual([1, 3, 4]);
    expect(result.summary.judgeCalls).toBe(3);
    expect(result.citations.map((citation) => [citation.verdict, citation.judged])).toEqual([
      ["unfetched", undefined],
      ["supported", undefined],
      ["unsupported", undefined],
      ["unfetched", undefined],
      ["supported", true],
      ["supported", true],
      ["unsupported", undefined]
    ]);
    expect(result.report).toContain(`${vendor(0)} [unfetched source: never.example]`);
    expect(result.report).toContain(`${vendor(2)} [unfetched source: never.example]`);
    expect(result.report).toContain(`${vendor(1)} [${SOURCE}]`);
  });

  it("makes no judge call when maxJudgeCalls is 0", async () => {
    const ledger = createFetchLedger();
    ledger.record(SOURCE, PAGE);
    let asked = 0;
    const result = await groundCitations(`${vendor(0)} [${SOURCE}]`, ledger, { maxJudgeCalls: 0, judge: async () => { asked += 1; return "supported"; } });
    expect(asked).toBe(0);
    expect(result.summary.judgeCalls).toBe(0);
    expect(result.citations[0]?.verdict).toBe("unsupported");
  });
});
