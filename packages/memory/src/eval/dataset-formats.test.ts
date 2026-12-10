import { describe, expect, it } from "vitest";
import { pdfConnector } from "../ingest/connector-pdf.js";
import { FORMAT_QUESTIONS, FORMAT_SOURCES } from "./dataset-formats.js";

/**
 * The format lane's PDF fixture must be a PDF the shipped connector reads. It once selected `/F1` with
 * no `/Resources /Font` anywhere in its page tree, so the connector (correctly) refused it and
 * `memory-eval-cli --benchmarks formats` failed before scoring anything.
 */
describe("format lane fixtures", () => {
  const pdf = FORMAT_SOURCES.find((source) => source.mediaType === "application/pdf");

  it("declares the font its content streams select", () => {
    expect(pdf?.bytes).toBeDefined();
    const raw = new TextDecoder("latin1").decode(pdf!.bytes!);
    expect(raw).toMatch(/\/Resources<<\/Font<<\/F1 \d+ 0 R>>>>/);
    expect(raw).toMatch(/\/Type\/Font\/Subtype\/Type1\/BaseFont\/Helvetica/);
  });

  it("parses through the PDF connector with every page's text", () => {
    const parsed = pdfConnector().parse({
      uri: pdf!.uri,
      bytes: pdf!.bytes!,
      mediaType: pdf!.mediaType,
      filename: pdf!.filename
    });
    const text = JSON.stringify(parsed);
    for (const question of FORMAT_QUESTIONS.filter((entry) => entry.id.startsWith("pdf-"))) {
      for (const span of question.requiredSpans) {
        expect(text).toContain(span);
      }
    }
  });
});
