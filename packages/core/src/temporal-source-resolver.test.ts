import { describe, expect, it } from "vitest";
import {
  buildMediaWikiRevisionUrl,
  buildWaybackCdxUrl,
  buildWaybackRawUrl,
  extractTemporalCutoff,
  normalizeTemporalDate,
} from "./temporal-source-resolver.js";

describe("temporal-source-resolver", () => {
  it("extracts explicit historical cutoffs from prompts", () => {
    const may30 = extractTemporalCutoff("Navigate to the revision as of May 30th, 2023.");
    expect(may30?.isoTimestamp).toBe("2023-05-30T23:59:59Z");
    expect(may30?.waybackTimestamp).toBe("20230530235959");

    const end2022 = extractTemporalCutoff("What was the record at the end of 2022?");
    expect(end2022?.isoTimestamp).toBe("2022-12-31T23:59:59Z");
    expect(end2022?.waybackTimestamp).toBe("20221231235959");

    const priorJune = extractTemporalCutoff("Disregard any changes made prior to June 2023.");
    expect(priorJune?.isoTimestamp).toBe("2023-06-30T23:59:59Z");

    const iso = extractTemporalCutoff("Check the page as of 2023-06-04.");
    expect(iso?.isoTimestamp).toBe("2023-06-04T23:59:59Z");
  });

  it("normalizes explicit as_of_date strings", () => {
    expect(normalizeTemporalDate("2023-06-04")?.isoTimestamp).toBe("2023-06-04T23:59:59Z");
    expect(normalizeTemporalDate("2023-06")?.isoTimestamp).toBe("2023-06-30T23:59:59Z");
    expect(normalizeTemporalDate("2022")?.isoTimestamp).toBe("2022-12-31T23:59:59Z");
    expect(normalizeTemporalDate("4 February 2021")?.waybackTimestamp).toBe("20210204235959");
    expect(normalizeTemporalDate("invalid-date")).toBeUndefined();
  });

  it("builds deterministic MediaWiki revision and Wayback URLs", () => {
    const mw = buildMediaWikiRevisionUrl("Baghdad", "2023-05-30T23:59:59Z", "en");
    const parsedMw = new URL(mw);
    expect(parsedMw.hostname).toBe("en.wikipedia.org");
    expect(parsedMw.searchParams.get("rvstart")).toBe("2023-05-30T23:59:59Z");
    expect(parsedMw.searchParams.get("rvslots")).toBe("main");
    expect(parsedMw.searchParams.get("titles")).toBe("Baghdad");

    const cdx = buildWaybackCdxUrl("https://example.com/menu.pdf", "20230607235959");
    const parsedCdx = new URL(cdx);
    expect(parsedCdx.hostname).toBe("web.archive.org");
    expect(parsedCdx.searchParams.get("to")).toBe("20230607235959");
    expect(parsedCdx.searchParams.get("filter")).toBe("statuscode:200");

    expect(buildWaybackRawUrl("20230607120000", "https://example.com/menu.pdf")).toBe(
      "https://web.archive.org/web/20230607120000id_/https://example.com/menu.pdf",
    );
  });
});
