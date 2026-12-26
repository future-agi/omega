import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createArtifactFs, type ArtifactFS } from "../../artifact/index.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "../../../types.js";
import { DocError } from "./errors.js";
import { MAX_TABLE_COLS, normalizeDocSpec } from "./normalize.js";
import { renderDocHtml, renderInline } from "./render.js";
import { generateDocSpec } from "./spec.js";
import { createDocStore } from "./store.js";
import { docSpecToMarkdown, exportDoc, slugify } from "./export.js";
import { docGenerator, docInputFromOptions } from "./generator.js";
import { DOC_SPEC_VERSION, type DocSpec } from "./types.js";

/** A stub provider that returns a fixed body — hermetic, no network. */
function stubProvider(body: string): ModelProvider {
  return {
    id: "stub:test",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return { content: body };
    }
  };
}

const SAMPLE_DOC = {
  title: "Mobile Checkout PRD",
  subtitle: "A one-tap checkout for the iOS and Android apps",
  metadata: { docType: "Product Requirements", audience: "Payments squad" },
  blocks: [
    { kind: "heading", level: 1, text: "Overview" },
    { kind: "paragraph", text: "This PRD defines a **one-tap** checkout to cut cart abandonment. It targets *returning* users with a saved card." },
    { kind: "callout", tone: "warn", title: "Constraint", text: "Must pass PCI review before GA." },
    { kind: "heading", level: 1, text: "Requirements" },
    {
      kind: "table",
      columns: ["Requirement", "Priority", "Owner"],
      rows: [
        ["Saved-card one-tap", "P0", "Ana"],
        ["Guest fallback", "P1", "Ravi"]
      ],
      caption: "Launch requirements"
    },
    { kind: "list", items: [{ text: "Sub-2s checkout" }, { text: "Fraud checks", items: [{ text: "Velocity rules" }] }] },
    { kind: "heading", level: 2, text: "Non-goals" },
    { kind: "paragraph", text: "Subscriptions are out of scope for v1." },
    { kind: "quote", text: "Checkout is where trust is won or lost.", attribution: "VP Product" },
    { kind: "code", language: "json", code: "{\n  \"oneTap\": true\n}" },
    { kind: "heading", level: 1, text: "Next steps" },
    { kind: "paragraph", text: "See [the tracker](https://example.com/tracker)." }
  ]
};

describe("doc normalize", () => {
  it("produces a versioned, well-formed spec with typed blocks", () => {
    const spec = normalizeDocSpec(SAMPLE_DOC);
    expect(spec.version).toBe(DOC_SPEC_VERSION);
    expect(spec.title).toBe("Mobile Checkout PRD");
    expect(spec.metadata?.docType).toBe("Product Requirements");
    const kinds = spec.blocks.map((b) => b.kind);
    expect(kinds).toContain("heading");
    expect(kinds).toContain("table");
    expect(kinds).toContain("list");
    expect(kinds).toContain("callout");
    expect(kinds).toContain("code");
    expect(kinds).toContain("quote");
  });

  it("coerces loose kinds + aliases and infers structure", () => {
    const spec = normalizeDocSpec({
      title: "Loose",
      blocks: [
        "a bare string becomes a paragraph",
        { type: "h2", text: "Aliased heading" },
        { bullets: ["inferred", "list"] },
        { type: "note", text: "inferred callout" }
      ]
    });
    expect(spec.blocks[0]).toMatchObject({ kind: "paragraph" });
    expect(spec.blocks[1]).toMatchObject({ kind: "heading", level: 2 });
    expect(spec.blocks[2]).toMatchObject({ kind: "list" });
    expect(spec.blocks[3]).toMatchObject({ kind: "callout" });
  });

  it("rectangularizes a ragged table and clamps to the column cap", () => {
    const spec = normalizeDocSpec({
      title: "T",
      blocks: [{ kind: "table", columns: ["A", "B"], rows: [["1"], ["2", "3", "4"]] }]
    });
    const table = spec.blocks.find((b) => b.kind === "table");
    expect(table?.kind).toBe("table");
    if (table?.kind === "table") {
      const width = table.columns.length;
      expect(width).toBeLessThanOrEqual(MAX_TABLE_COLS);
      expect(table.rows.every((r) => r.length === width)).toBe(true);
    }
  });

  it("derives a title from the prompt and synthesizes a block when the model gives none", () => {
    const spec = normalizeDocSpec({}, { input: { prompt: "Write a report on offshore wind economics" } });
    expect(spec.title.toLowerCase()).toContain("offshore wind");
    expect(spec.title.toLowerCase()).not.toContain("write a report");
    expect(spec.blocks.length).toBeGreaterThanOrEqual(1);
  });

  it("carries generator + input metadata", () => {
    const spec = normalizeDocSpec({ title: "X", blocks: [] }, { input: { prompt: "p", docType: "brief" }, generator: "gemini:test" });
    expect(spec.metadata?.generator).toBe("gemini:test");
    expect(spec.metadata?.docType).toBe("brief");
  });
});

describe("doc render", () => {
  it("is a pure function: identical spec -> byte-identical HTML", () => {
    const spec = normalizeDocSpec(SAMPLE_DOC);
    expect(renderDocHtml(spec)).toBe(renderDocHtml(spec));
  });

  it("emits a self-contained document with no external resource references", () => {
    const html = renderDocHtml(normalizeDocSpec(SAMPLE_DOC));
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).toContain("<script>");
    expect(html).not.toMatch(/https?:\/\/[^"']*\.(css|js|woff|png|jpg|svg)/);
    expect(html).not.toContain("<link");
    expect(html).not.toContain(" src=");
  });

  it("renders each block's signature markup + a TOC with deterministic anchors", () => {
    const html = renderDocHtml(normalizeDocSpec(SAMPLE_DOC));
    expect(html).toContain('class="toc"');
    expect(html).toContain('href="#sec-1"');
    expect(html).toContain('<h2 class="sec" id="sec-1">');
    expect(html).toContain("<table>");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<pre>");
    expect(html).toContain('class="callout" data-tone="warn"');
    expect(html).toContain("Launch requirements");
  });

  it("numbers sections by level-1 ordinal, agreeing between the TOC and the body (a level-2 heading does not advance it)", () => {
    // Overview(1), sub(2), Requirements(1), Metrics(1): the level-2 must not bump the section count.
    const spec = normalizeDocSpec({
      title: "Numbering",
      blocks: [
        { kind: "heading", level: 1, text: "Overview" },
        { kind: "heading", level: 2, text: "Background" },
        { kind: "heading", level: 1, text: "Requirements" },
        { kind: "heading", level: 1, text: "Metrics" }
      ]
    });
    const html = renderDocHtml(spec);
    // "Requirements" is the 2nd level-1 section in BOTH the body heading and the TOC.
    expect(html).toMatch(/<h2 class="sec" id="sec-3"><span class="n">2<\/span><span>Requirements<\/span>/);
    expect(html).toMatch(/<h2 class="sec" id="sec-4"><span class="n">3<\/span><span>Metrics<\/span>/);
    expect(html).toContain('href="#sec-3"');
    expect(html).toMatch(/<span class="n">2\.<\/span> Requirements/);
    expect(html).toMatch(/<span class="n">3\.<\/span> Metrics/);
  });

  it("honors an initial theme override", () => {
    const spec = normalizeDocSpec(SAMPLE_DOC);
    expect(renderDocHtml(spec, { theme: "dark" })).toContain('data-doc-theme="dark"');
  });

  it("HTML-escapes untrusted spec content (no injection)", () => {
    const spec = normalizeDocSpec({
      title: "<script>alert(1)</script>",
      blocks: [{ kind: "paragraph", text: "<img src=x onerror=alert(2)>" }]
    });
    const html = renderDocHtml(spec);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<img src=x onerror");
  });
});

describe("doc inline formatting", () => {
  it("applies bold, italic, and code over escaped text", () => {
    expect(renderInline("a **bold** and *em* and `code`")).toBe("a <strong>bold</strong> and <em>em</em> and <code>code</code>");
  });

  it("keeps a safe http link but degrades a javascript: url to plain text", () => {
    expect(renderInline("[ok](https://x.dev)")).toContain('<a href="https://x.dev"');
    const evil = renderInline("[click](javascript:alert(1))");
    expect(evil).not.toContain("<a ");
    expect(evil).toContain("click");
  });

  it("never introduces a tag from angle brackets in text", () => {
    expect(renderInline("<b>hi</b>")).toBe("&lt;b&gt;hi&lt;/b&gt;");
  });
});

describe("doc spec generation (stub provider)", () => {
  it("generates + normalizes a spec from a fenced/prose-wrapped model body", async () => {
    const provider = stubProvider("Sure, here is your document:\n```json\n" + JSON.stringify(SAMPLE_DOC) + "\n```\nDone.");
    const spec = await generateDocSpec(provider, { prompt: "mobile checkout prd" });
    expect(spec.blocks.length).toBeGreaterThan(3);
    expect(spec.metadata?.generator).toBe("stub:test");
    expect(spec.metadata?.prompt).toBe("mobile checkout prd");
  });

  it("throws generation_failed when the model returns no JSON object", async () => {
    const provider = stubProvider("I cannot do that.");
    await expect(generateDocSpec(provider, { prompt: "x" })).rejects.toBeInstanceOf(DocError);
  });
});

describe("doc store (content-addressed)", () => {
  let root: string;
  let artifactFs: ArtifactFS;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "omega-doc-store-"));
    artifactFs = createArtifactFs({ root });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("generate -> stores spec + html as content-addressed artifacts and round-trips by id", async () => {
    const store = createDocStore({
      artifactFs,
      generateSpec: async (input) => generateDocSpec(stubProvider(JSON.stringify(SAMPLE_DOC)), input)
    });
    const doc = await store.generate({ prompt: "mobile checkout prd" });

    expect(doc.docId).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(doc.docId).toBe(doc.specRef.id);
    expect(doc.htmlRef.contentType).toContain("text/html");
    expect(doc.blockCount).toBe(doc.spec.blocks.length);

    const fetched = await store.getSpec(doc.docId);
    expect(fetched.title).toBe(doc.spec.title);
    const html = await store.getHtml(doc.docId);
    expect(html).toBe(renderDocHtml(doc.spec));
    expect(await store.has(doc.docId)).toBe(true);
  });

  it("same spec bytes -> same docId (reproducible identity)", async () => {
    const store = createDocStore({ artifactFs, generateSpec: async () => normalizeDocSpec(SAMPLE_DOC) as DocSpec });
    const a = await store.generate({ prompt: "one" });
    const b = await store.generate({ prompt: "two" });
    expect(a.docId).toBe(b.docId);
  });

  it("rejects a malformed doc id and reports not_found for an absent one", async () => {
    const store = createDocStore({ artifactFs, generateSpec: async () => normalizeDocSpec(SAMPLE_DOC) as DocSpec });
    await expect(store.getSpec("not-a-doc")).rejects.toMatchObject({ code: "invalid_doc_id" });
    await expect(store.getSpec(`sha256-${"a".repeat(64)}`)).rejects.toMatchObject({ code: "not_found" });
  });

  it("putSpec normalizes + persists an edited spec", async () => {
    const store = createDocStore({ artifactFs, generateSpec: async () => normalizeDocSpec(SAMPLE_DOC) as DocSpec });
    const doc = await store.putSpec({ title: "Edited", blocks: [{ kind: "paragraph", text: "one" }] });
    expect(doc.title).toBe("Edited");
    const fetched = await store.getSpec(doc.docId);
    expect(fetched.title).toBe("Edited");
  });
});

describe("doc export", () => {
  it("exports canonical Markdown with headings, a table, and a list", async () => {
    const spec = normalizeDocSpec(SAMPLE_DOC);
    const md = docSpecToMarkdown(spec);
    expect(md.startsWith("# Mobile Checkout PRD")).toBe(true);
    expect(md).toContain("## Overview");
    expect(md).toContain("| Requirement | Priority | Owner |");
    expect(md).toContain("| --- |");
    expect(md).toContain("- Sub-2s checkout");
    expect(md).toContain("  - Velocity rules");

    const out = await exportDoc(spec, "md");
    expect(out.mime).toContain("text/markdown");
    expect(out.filename).toBe("mobile-checkout-prd.md");
    expect(new TextDecoder().decode(out.bytes)).toBe(md);
  });

  it("exports self-contained HTML", async () => {
    const out = await exportDoc(normalizeDocSpec(SAMPLE_DOC), "html");
    expect(out.mime).toContain("text/html");
    expect(new TextDecoder().decode(out.bytes).startsWith("<!doctype html>")).toBe(true);
  });

  it("throws unsupported_format for pdf without an injected renderer, but works with one", async () => {
    const spec = normalizeDocSpec(SAMPLE_DOC);
    await expect(exportDoc(spec, "pdf")).rejects.toMatchObject({ code: "unsupported_format" });
    const out = await exportDoc(spec, "pdf", { htmlToPdf: async () => new Uint8Array([37, 80, 68, 70]) });
    expect(out.mime).toBe("application/pdf");
    expect(out.filename).toBe("mobile-checkout-prd.pdf");
  });

  it("slugifies titles safely", () => {
    expect(slugify("Hello, World! 2026")).toBe("hello-world-2026");
    expect(slugify("///")).toBe("document");
  });
});

describe("doc generator (DeliverableGenerator adapter)", () => {
  it("maps options, generates via the injected gemini port, renders, and exports", async () => {
    expect(docGenerator.kind).toBe("doc");
    const gemini = stubProvider(JSON.stringify(SAMPLE_DOC));
    const { title, spec } = await docGenerator.generate({ prompt: "prd", options: { docType: "PRD", tone: "Executive" } }, { gemini });
    expect(title).toBe("Mobile Checkout PRD");
    expect(spec.blocks.length).toBeGreaterThan(3);

    const html = docGenerator.render(spec, { theme: "light" });
    expect(html.startsWith("<!doctype html>")).toBe(true);

    const md = await docGenerator.export!(spec, "md");
    expect(md.mime).toContain("text/markdown");
  });

  it("maps a free-form options bag onto typed input fields", () => {
    const input = docInputFromOptions("brief", { type: "report", style: "Plain", audience: "Board", sections: "5" });
    expect(input).toMatchObject({ prompt: "brief", docType: "report", tone: "Plain", audience: "Board", sections: 5 });
  });
});

describe("a long table", () => {
  it("keeps all 300 rows and 12 columns of a table, and all 300 entries of a list", () => {
    const columns = Array.from({ length: 12 }, (_, i) => `c${i}`);
    const rows = Array.from({ length: 300 }, (_, r) => columns.map((_, c) => `${r}-${c}`));
    const spec = normalizeDocSpec({
      title: "Orders",
      blocks: [{ kind: "table", columns, rows }, { kind: "list", items: rows.map((row) => ({ text: row[0] })) }]
    });
    const text = JSON.stringify(spec);
    expect(text).toContain("299-11");
    expect(text.match(/"299-0"/g)?.length).toBe(2);
  });
});

describe("a table on paper", () => {
  const table = (columns: number) =>
    renderDocHtml(
      normalizeDocSpec({
        title: "Orders",
        blocks: [
          {
            kind: "table",
            columns: Array.from({ length: columns }, (_, i) => `c${i}`),
            rows: [Array.from({ length: columns }, (_, i) => `v${i}`)],
          },
        ],
      }),
    );

  it("is not cut at the edge of the page, and one with many columns has smaller type there", () => {
    expect(table(20)).toContain('<div class="tw wide"><table>');
    expect(table(8)).toContain('<div class="tw"><table>');
    const print = table(20).split("@media print{")[1]!;
    expect(print).toContain(".tw{overflow:visible}");
    expect(print).toContain("tbody td{overflow-wrap:anywhere}"); // a long word does not push the last columns off the page
    expect(print).toMatch(/\.tw\.wide th,\.tw\.wide td\{[^}]*overflow-wrap:anywhere/u);
    expect(print).not.toMatch(/\.tw[^{}]*\{break-inside:avoid\}/u);
  });
});
