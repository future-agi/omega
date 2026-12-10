import { describe, expect, it } from "vitest";
import { extractDocumentText } from "./document-text.js";
import { deckToPptx } from "./harness-os/deliverables/deck/pptx.js";
import { normalizeDeckSpec } from "./harness-os/deliverables/deck/normalize.js";
import { pptxPackage, textShape } from "./office-package.fixture.js";

const table = [
  '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>',
  "<a:graphic><a:graphicData><a:tbl>",
  '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>Segment</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Share</a:t></a:r></a:p></a:txBody></a:tc></a:tr>',
  '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>Retail</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>41%</a:t></a:r></a:p></a:txBody></a:tc></a:tr>',
  "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>"
].join("");
const picture = '<p:pic><p:nvPicPr><p:cNvPr id="6" name="Picture 6" descr="Market map"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill/><p:spPr/></p:pic>';

describe("PPTX text for file_read", () => {
  it("reads slides in presentation order with titles, levels, tables, pictures and notes", () => {
    const deck = pptxPackage([
      {
        shapes: [
          textShape("Market overview", "title"),
          textShape(["Share is concentrated", [1, "Top two hold 63%"], "Entry is slow"], ""),
          textShape("12", "sldNum"),
          table,
          picture
        ].join(""),
        notes: [textShape("Slide image", "sldImg"), textShape(["Stress the 63% figure.", "Source: agency data."], "body"), textShape("1", "sldNum")].join("")
      },
      { shapes: textShape("Appendix", "title"), hidden: true },
      {
        shapes: [
          '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">',
          `<mc:Choice Requires="p14">${textShape("Shown once")}</mc:Choice><mc:Fallback>${textShape("Shown once")}</mc:Fallback>`,
          "</mc:AlternateContent>"
        ].join("")
      }
    ]);
    const result = extractDocumentText(deck, "board-deck.pptx");
    expect(result.format).toBe("PPTX presentation");
    expect(result.text.split("\n")).toEqual([
      "[slide 1 of 3]",
      "# Market overview",
      "Share is concentrated",
      "  Top two hold 63%",
      "Entry is slow",
      "| Segment | Share |",
      "| Retail | 41% |",
      "[image: Market map]",
      "[notes]",
      "Stress the 63% figure.",
      "Source: agency data.",
      "",
      "[slide 2 of 3, hidden]",
      "# Appendix",
      "",
      "[slide 3 of 3]",
      "Shown once",
      ""
    ]);
    expect(result.text).not.toContain("Click to add title");
  });

  it("reads a deck Omega generated, slide by slide", () => {
    const spec = normalizeDeckSpec({
      title: "Series A",
      theme: { preset: "midnight", mode: "dark" },
      slides: [
        { layout: "title", title: "Omega", subtitle: "The agent operating system" },
        { layout: "metrics", title: "Traction", metrics: [{ value: "3.2x", label: "faster debugging" }] }
      ]
    });
    const result = extractDocumentText(deckToPptx(spec), "series-a.pptx");
    const slides = result.text.split(/\n(?=\[slide )/u);
    expect(slides[0]).toMatch(/^\[slide 1 of \d+\]\nOmega\nThe agent operating system/u);
    expect(slides[1]).toContain("Traction\n3.2x\nfaster debugging");
  });

  it("reads a deck saved under a .docx name as the deck it is", () => {
    const deck = pptxPackage([{ shapes: textShape("Renamed", "title") }]);
    const result = extractDocumentText(deck, "misnamed.docx");
    expect(result.format).toBe("PPTX presentation");
    expect(result.text).toBe("[slide 1 of 1]\n# Renamed\n");
  });
});
