import { describe, expect, it } from "vitest";
import { extractDocumentText } from "./document-text.js";
import { formatListNumber } from "./docx-numbering.js";
import { docxPackage, paragraph, wordPart } from "./office-package.fixture.js";

const STYLES = wordPart("styles", [
  '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>',
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>',
  '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Heading1"/></w:style>',
  // A localised style id: the built-in name is what marks the heading.
  '<w:style w:type="paragraph" w:styleId="berschrift3"><w:name w:val="heading 3"/></w:style>',
  '<w:style w:type="paragraph" w:styleId="Clause"><w:name w:val="Clause"/><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>',
  '<w:style w:type="paragraph" w:styleId="SubClause"><w:name w:val="Sub Clause"/><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>'
].join(""));

const NUMBERING = wordPart("numbering", [
  '<w:abstractNum w:abstractNumId="0">',
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>',
  '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="(%2)"/></w:lvl>',
  "</w:abstractNum>",
  '<w:abstractNum w:abstractNumId="1">',
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="Section %1"/><w:pStyle w:val="Clause"/></w:lvl>',
  '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/><w:pStyle w:val="SubClause"/></w:lvl>',
  "</w:abstractNum>",
  '<w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val=""/></w:lvl></w:abstractNum>',
  '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>',
  '<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>',
  '<w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>',
  '<w:num w:numId="4"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride></w:num>'
].join(""));

const numbered = (text: string, numId: number, level = 0) =>
  paragraph(text, `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr>`);

function read(parts: Parameters<typeof docxPackage>[0]) {
  return extractDocumentText(docxPackage(parts), "agreement.docx");
}

describe("DOCX text for file_read", () => {
  it("reads paragraphs in order, one per line, with headings from paragraph styles", () => {
    const result = read({
      styles: STYLES,
      body: [
        paragraph("Credit Agreement", '<w:pStyle w:val="Title"/>'),
        paragraph("Definitions", '<w:pStyle w:val="Heading1"/>'),
        paragraph("Applicable Margin means 2.25% per annum."),
        paragraph("Interest", '<w:pStyle w:val="Heading2"/>'),
        paragraph("Payment Dates", '<w:pStyle w:val="berschrift3"/>'),
        paragraph("Outline-level heading", '<w:outlineLvl w:val="1"/>'),
        "<w:p/>",
        "<w:p/>",
        paragraph("Interest accrues daily.")
      ].join("")
    });
    expect(result.format).toBe("DOCX document");
    expect(result.text).toBe([
      "# Credit Agreement",
      "# Definitions",
      "Applicable Margin means 2.25% per annum.",
      "## Interest",
      "### Payment Dates",
      "## Outline-level heading",
      "",
      "Interest accrues daily.",
      ""
    ].join("\n"));
    expect(result.warnings).toEqual([]);
  });

  it("numbers list paragraphs the way the document shows them, from direct and style numbering", () => {
    const result = read({
      styles: STYLES,
      numbering: NUMBERING,
      body: [
        numbered("Conditions precedent", 1),
        numbered("Executed agreement", 1, 1),
        numbered("Legal opinion", 1, 1),
        numbered("Representations", 1),
        numbered("Accuracy", 1, 1),
        paragraph("Governing law", '<w:pStyle w:val="Clause"/>'),
        paragraph("New York law applies.", '<w:pStyle w:val="SubClause"/>'),
        paragraph("Disputes", '<w:pStyle w:val="Clause"/>'),
        numbered("first bullet", 3),
        numbered("restarted at five", 4),
        // numId 0 removes numbering the style would add.
        paragraph("Unnumbered clause", '<w:pStyle w:val="Clause"/><w:numPr><w:numId w:val="0"/></w:numPr>')
      ].join("")
    });
    expect(result.text.split("\n")).toEqual([
      "1. Conditions precedent",
      "  (a) Executed agreement",
      "  (b) Legal opinion",
      "2. Representations",
      "  (a) Accuracy",
      "Section 1 Governing law",
      "  1.1 New York law applies.",
      "Section 2 Disputes",
      "- first bullet",
      "5. restarted at five",
      "Unnumbered clause",
      ""
    ]);
  });

  it("writes one line per table row, cells joined, pipes escaped", () => {
    const cell = (inner: string) => `<w:tc><w:tcPr><w:tcW w:w="100" w:type="dxa"/></w:tcPr>${inner}</w:tc>`;
    const result = read({
      body: [
        paragraph("Pricing grid"),
        "<w:tbl><w:tblPr><w:tblStyle w:val=\"Grid\"/></w:tblPr><w:tblGrid><w:gridCol/></w:tblGrid>",
        `<w:tr>${cell(paragraph("Level"))}${cell(paragraph("Margin"))}</w:tr>`,
        `<w:tr>${cell(paragraph("I"))}${cell(`${paragraph("2.25%")}${paragraph("SOFR | Base")}`)}</w:tr>`,
        "</w:tbl>",
        paragraph("After the table.")
      ].join("")
    });
    expect(result.text.split("\n")).toEqual([
      "Pricing grid",
      "| Level | Margin |",
      "| I | 2.25% SOFR \\| Base |",
      "After the table.",
      ""
    ]);
  });

  it("reads tracked changes as accepted, skips field codes, and warns with the counts", () => {
    const result = read({
      body: [
        "<w:p>",
        '<w:r><w:t xml:space="preserve">The Borrower shall pay </w:t></w:r>',
        '<w:del w:id="1" w:author="Counsel"><w:r><w:delText>forty</w:delText></w:r></w:del>',
        '<w:ins w:id="2" w:author="Counsel"><w:r><w:t>fifty</w:t></w:r></w:ins>',
        '<w:r><w:t xml:space="preserve"> days after notice (page </w:t></w:r>',
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>',
        '<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>7</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>',
        "<w:r><w:t>).</w:t></w:r>",
        "</w:p>"
      ].join("")
    });
    expect(result.text).toBe("The Borrower shall pay fifty days after notice (page 7).\n");
    expect(result.text).not.toMatch(/forty|PAGE/u);
    expect(result.warnings[0]).toBe(
      "The document has tracked changes (1 insertions, 1 deletions, 0 moves). " +
      "The text shows them accepted: inserted text is included and deleted text is left out."
    );
  });

  it("reads a text box once (never its mc:Fallback copy) and marks images by their description", () => {
    const textBox = (text: string) => `<w:txbxContent>${paragraph(text)}</w:txbxContent>`;
    const result = read({
      namespaces: [
        'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"',
        'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"',
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
        'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"',
        'xmlns:v="urn:schemas-microsoft-com:vml"'
      ].join(" "),
      body: [
        "<w:p><w:r><w:t>Anchor paragraph.</w:t></w:r><w:r><mc:AlternateContent>",
        `<mc:Choice Requires="wps"><w:drawing><wp:anchor><wp:docPr id="1" name="Text Box 1"/><a:graphic><a:graphicData><wps:wsp><wps:txbx>${textBox("Boxed note")}</wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice>`,
        `<mc:Fallback><w:pict><v:shape><v:textbox>${textBox("Boxed note")}</v:textbox></v:shape></w:pict></mc:Fallback>`,
        "</mc:AlternateContent></w:r></w:p>",
        '<w:p><w:r><w:drawing><wp:inline><wp:docPr id="2" name="Picture 2" descr="Company logo"/><a:graphic><a:graphicData><a:blip r:embed="rId9"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
      ].join("")
    });
    expect(result.text.split("\n")).toEqual(["Anchor paragraph.", "Boxed note", "[image: Company logo]", ""]);
  });

  it("keeps tabs and line breaks, and resolves WordprocessingML under any prefix", () => {
    const result = extractDocumentText(docxPackage({
      prefix: "ns0",
      body: '<ns0:p><ns0:r><ns0:t>Name</ns0:t><ns0:tab/><ns0:t>Value</ns0:t><ns0:br/><ns0:t>second line</ns0:t></ns0:r></ns0:p>'
    }), "renamed-prefix.docx");
    expect(result.text).toBe("Name\tValue\nsecond line\n");
  });

  it("appends footnotes, comments with their anchors, and headers after the body", () => {
    const result = read({
      body: [
        "<w:p>",
        '<w:commentRangeStart w:id="7"/><w:r><w:t>The Lender may assign</w:t></w:r><w:commentRangeEnd w:id="7"/>',
        '<w:r><w:commentReference w:id="7"/></w:r>',
        '<w:r><w:t xml:space="preserve"> its rights.</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r>',
        "</w:p>"
      ].join(""),
      footnotes: wordPart("footnotes", [
        '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>',
        '<w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Subject to Section 9.4.</w:t></w:r></w:p></w:footnote>'
      ].join("")),
      comments: wordPart("comments", '<w:comment w:id="7" w:author="A. Rao"><w:p><w:r><w:t>Limit to affiliates?</w:t></w:r></w:p></w:comment>'),
      header: wordPart("hdr", paragraph("CONFIDENTIAL DRAFT"))
    });
    expect(result.text.split("\n")).toEqual([
      "The Lender may assign its rights.[^1]",
      "",
      "[footnotes and endnotes]",
      "[^1]: Subject to Section 9.4.",
      "",
      "[comments]",
      '[comment 1: A. Rao] on "The Lender may assign": Limit to affiliates?',
      "",
      "[headers and footers]",
      "CONFIDENTIAL DRAFT",
      ""
    ]);
  });

  it("opens a Word file whose embedded media exceed the per-entry ratio limit, since media are never inflated", () => {
    const result = read({
      body: paragraph("Signed copy attached."),
      extra: [{ name: "word/media/scan.bmp", data: new Uint8Array(2 * 1024 * 1024), deflate: true }]
    });
    expect(result.text).toBe("Signed copy attached.\n");
  });

  it("fails with a reason, never bytes, when the package is not a readable Word document", () => {
    expect(() => extractDocumentText(Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.alloc(40)]), "broken.docx"))
      .toThrow(/^file_read: DOCX ZIP end-of-central-directory record was not found\.$/u);
    const noDocument = docxPackage({ body: paragraph("x") });
    expect(() => extractDocumentText(noDocument.subarray(0, noDocument.length - 30), "cut.docx")).toThrow(/^file_read: /u);
  });

  it("formats list counters as Word does", () => {
    expect([1, 26, 27, 28].map((value) => formatListNumber(value, "lowerLetter"))).toEqual(["a", "z", "aa", "bb"]);
    expect([4, 9, 14, 1990].map((value) => formatListNumber(value, "upperRoman"))).toEqual(["IV", "IX", "XIV", "MCMXC"]);
    expect([3, 11, 22].map((value) => formatListNumber(value, "ordinal"))).toEqual(["3rd", "11th", "22nd"]);
    expect(formatListNumber(7, "decimalZero")).toBe("07");
  });
});
