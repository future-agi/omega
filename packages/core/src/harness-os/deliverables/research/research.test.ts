import { describe, expect, it } from "vitest";

import type { ModelProvider, ModelRequest, ModelResponse } from "../../../types.js";
import { ResearchError } from "./errors.js";
import {
  MAX_CITATIONS_PER_FINDING,
  MAX_SECTIONS,
  buildCitationIndex,
  normalizeResearchSpec,
  sourceKey
} from "./normalize.js";
import { renderResearchHtml, renderInline } from "./render.js";
import { generateResearchSpec } from "./spec.js";
import { exportResearch, researchSpecToMarkdown, slugify } from "./export.js";
import { researchGenerator, researchInputFromOptions } from "./generator.js";
import { RESEARCH_SPEC_VERSION, type ResearchSpec } from "./types.js";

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

const SAMPLE_RESEARCH = {
  title: "Competitive Landscape for AI Agent Frameworks in 2026",
  question: "Who leads the AI agent framework market in 2026, and on what axes do they compete?",
  summary:
    "The market has consolidated around **three** archetypes: orchestration libraries, hosted agent platforms, and OS-style runtimes. Runtimes lead on governance and long-horizon tasks.",
  sections: [
    {
      heading: "Market structure",
      summary: "The field splits into three archetypes with different buyers.",
      findings: [
        {
          claim: "Hosted platforms captured the majority of new enterprise seats in 2026.",
          detail: "Vendor filings put hosted-platform seat growth at *62%* year over year, versus 21% for self-hosted libraries.",
          sources: [
            { title: "State of Agent Platforms 2026", url: "https://example.com/state-2026" },
            { title: "Enterprise Agent Survey", url: "https://example.com/survey" }
          ]
        },
        {
          claim: "OS-style runtimes differentiate on governance and receipts.",
          detail: "Only runtimes ship signed, replayable audit trails, a hard requirement in regulated buyers.",
          sources: [{ title: "State of Agent Platforms 2026", url: "https://example.com/state-2026" }]
        }
      ]
    },
    {
      heading: "Technical approaches",
      findings: [
        {
          claim: "Long-horizon reliability is the primary technical battleground.",
          detail: "Benchmarks converge on multi-step task completion as the discriminating metric [see tracker](https://example.com/bench).",
          sources: [{ title: "Agent Benchmark Tracker", url: "https://example.com/bench" }]
        }
      ]
    },
    {
      heading: "Adoption drivers",
      findings: [
        {
          claim: "Procurement now gates on auditability, not raw capability.",
          detail: "Security review is the top cited blocker to production rollout.",
          sources: [{ title: "Enterprise Agent Survey", url: "https://example.com/survey" }]
        }
      ]
    }
  ],
  sources: [
    { title: "State of Agent Platforms 2026", url: "https://example.com/state-2026", note: "Primary market report" }
  ]
};

describe("research normalize", () => {
  it("produces a versioned, well-formed spec with a summary, sections, findings, and consolidated sources", () => {
    const spec = normalizeResearchSpec(SAMPLE_RESEARCH);
    expect(spec.version).toBe(RESEARCH_SPEC_VERSION);
    expect(spec.title).toContain("AI Agent Frameworks");
    expect(spec.question.length).toBeGreaterThan(0);
    expect(spec.summary.length).toBeGreaterThan(0);
    expect(spec.sections.length).toBe(3);
    expect(spec.sections[0]!.findings.length).toBe(2);
    // 4 distinct source keys across the report, deduped into one consolidated list.
    expect(spec.sources.map((s) => s.title)).toEqual([
      "State of Agent Platforms 2026",
      "Enterprise Agent Survey",
      "Agent Benchmark Tracker"
    ]);
    // A top-level note survives consolidation onto the matching finding source.
    expect(spec.sources[0]!.note).toBe("Primary market report");
  });

  it("guarantees a summary and at least one section+finding even from an empty object", () => {
    const spec = normalizeResearchSpec({}, { input: { prompt: "the economics of offshore wind" } });
    expect(spec.title.toLowerCase()).toContain("offshore wind");
    expect(spec.summary.length).toBeGreaterThan(0);
    expect(spec.sections.length).toBeGreaterThanOrEqual(1);
    expect(spec.sections[0]!.findings.length).toBeGreaterThanOrEqual(1);
  });

  it("synthesizes an executive summary from section headings when the model omits one", () => {
    const spec = normalizeResearchSpec({
      title: "T",
      question: "Q",
      sections: [{ heading: "Alpha", findings: [{ claim: "a", detail: "b" }] }, { heading: "Beta", findings: [{ claim: "c", detail: "d" }] }]
    });
    expect(spec.summary).toContain("Alpha");
    expect(spec.summary).toContain("Beta");
  });

  it("coerces loose finding shapes and bare-string findings", () => {
    const spec = normalizeResearchSpec({
      title: "Loose",
      question: "Q",
      sections: [
        { heading: "S", points: ["a bare string claim", { point: "aliased claim", evidence: "aliased detail", references: ["https://x.dev/a"] }] }
      ]
    });
    const findings = spec.sections[0]!.findings;
    expect(findings[0]).toMatchObject({ claim: "a bare string claim" });
    expect(findings[1]).toMatchObject({ claim: "aliased claim", detail: "aliased detail" });
    expect(findings[1]!.sources?.[0]).toMatchObject({ url: "https://x.dev/a" });
  });

  it("dedupes citations within a finding and across the report by url-then-title key", () => {
    const spec = normalizeResearchSpec({
      title: "T",
      question: "Q",
      sections: [
        {
          heading: "S",
          findings: [
            { claim: "c1", detail: "d1", sources: [{ title: "A", url: "https://a.dev" }, { title: "A dup", url: "https://a.dev" }] },
            { claim: "c2", detail: "d2", sources: [{ title: "By title only" }, { title: "By title only" }] }
          ]
        }
      ]
    });
    // Finding 1's two citations collapse to one (same url); consolidated list has 2 distinct entries.
    expect(spec.sections[0]!.findings[0]!.sources!.length).toBe(1);
    expect(spec.sources.length).toBe(2);
    const index = buildCitationIndex(spec.sources);
    expect(index.get(sourceKey({ title: "A", url: "https://a.dev" }))).toBe(1);
    expect(index.get(sourceKey({ title: "By title only" }))).toBe(2);
  });

  it("drops non-http citation urls (no javascript: scheme survives)", () => {
    const spec = normalizeResearchSpec({
      title: "T",
      question: "Q",
      sections: [{ heading: "S", findings: [{ claim: "c", detail: "d", sources: [{ title: "Evil", url: "javascript:alert(1)" }] }] }]
    });
    expect(spec.sources[0]!.url).toBeUndefined();
  });

  it("clamps runaway section and citation counts", () => {
    const sections = Array.from({ length: MAX_SECTIONS + 10 }, (_, i) => ({ heading: `S${i}`, findings: [{ claim: "c", detail: "d" }] }));
    const bigCitations = Array.from({ length: MAX_CITATIONS_PER_FINDING + 5 }, (_, i) => ({ title: `S${i}`, url: `https://x.dev/${i}` }));
    const spec = normalizeResearchSpec({
      title: "T",
      question: "Q",
      sections: [{ heading: "Big", findings: [{ claim: "c", detail: "d", sources: bigCitations }] }, ...sections]
    });
    expect(spec.sections.length).toBeLessThanOrEqual(MAX_SECTIONS);
    expect(spec.sections[0]!.findings[0]!.sources!.length).toBeLessThanOrEqual(MAX_CITATIONS_PER_FINDING);
  });
});

describe("research render", () => {
  it("is a pure function: identical spec -> byte-identical HTML", () => {
    const spec = normalizeResearchSpec(SAMPLE_RESEARCH);
    expect(renderResearchHtml(spec)).toBe(renderResearchHtml(spec));
  });

  it("emits a self-contained report with no external asset references", () => {
    const html = renderResearchHtml(normalizeResearchSpec(SAMPLE_RESEARCH));
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).toContain("<script>");
    // No external stylesheet/script/font/image assets (citation hrefs to article pages are allowed).
    expect(html).not.toMatch(/https?:\/\/[^"']*\.(css|js|woff2?|png|jpe?g|svg|gif)/);
    expect(html).not.toContain("<link");
    expect(html).not.toContain(" src=");
  });

  it("renders the exec summary, numbered sections, a TOC, and inline citations that link to the sources list", () => {
    const html = renderResearchHtml(normalizeResearchSpec(SAMPLE_RESEARCH));
    expect(html).toContain('class="exec"');
    expect(html).toContain("Executive summary");
    expect(html).toContain('class="toc"');
    expect(html).toContain('<section class="sec" id="sec-1">');
    expect(html).toContain('<span class="n">1</span>');
    // First finding cites sources 1 and 2 (State of Agent Platforms, Enterprise Agent Survey).
    expect(html).toContain('<a class="cite" href="#ref-1"');
    expect(html).toContain('<a class="cite" href="#ref-2"');
    // The consolidated sources list carries the citation targets.
    expect(html).toContain('<section class="sources" id="sources"');
    expect(html).toContain('<li id="ref-1">');
    expect(html).toContain('<li id="ref-3">');
  });

  it("citation numbers agree between the inline markers and the sources list order", () => {
    const spec = normalizeResearchSpec(SAMPLE_RESEARCH);
    const index = buildCitationIndex(spec.sources);
    // "Agent Benchmark Tracker" is the 3rd consolidated source; its finding must cite [3].
    expect(index.get(sourceKey({ title: "Agent Benchmark Tracker", url: "https://example.com/bench" }))).toBe(3);
    const html = renderResearchHtml(spec);
    expect(html).toContain('<a class="cite" href="#ref-3"');
  });

  it("honors an initial theme override", () => {
    const spec = normalizeResearchSpec(SAMPLE_RESEARCH);
    expect(renderResearchHtml(spec, { theme: "dark" })).toContain('data-report-theme="dark"');
  });

  it("HTML-escapes untrusted spec content (no injection)", () => {
    const spec = normalizeResearchSpec({
      title: "<script>alert(1)</script>",
      question: "Q",
      summary: "<img src=x onerror=alert(2)>",
      sections: [{ heading: "<b>h</b>", findings: [{ claim: "<i>c</i>", detail: "d" }] }]
    });
    const html = renderResearchHtml(spec);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<img src=x onerror");
  });
});

describe("research inline formatting", () => {
  it("applies bold, italic, and code over escaped text", () => {
    expect(renderInline("a **bold** and *em* and `code`")).toBe("a <strong>bold</strong> and <em>em</em> and <code>code</code>");
  });

  it("keeps a safe http link but degrades a javascript: url to plain text", () => {
    expect(renderInline("[ok](https://x.dev)")).toContain('<a href="https://x.dev"');
    const evil = renderInline("[click](javascript:alert(1))");
    expect(evil).not.toContain("<a ");
    expect(evil).toContain("click");
  });
});

describe("research spec generation (stub provider)", () => {
  it("generates + normalizes a spec from a fenced/prose-wrapped model body", async () => {
    const provider = stubProvider("Here is the report:\n```json\n" + JSON.stringify(SAMPLE_RESEARCH) + "\n```\nDone.");
    const spec = await generateResearchSpec(provider, { prompt: "ai agent frameworks 2026" });
    expect(spec.sections.length).toBe(3);
    expect(spec.metadata?.generator).toBe("stub:test");
    expect(spec.metadata?.prompt).toBe("ai agent frameworks 2026");
  });

  it("throws generation_failed when the model returns no JSON object", async () => {
    const provider = stubProvider("I cannot do that.");
    await expect(generateResearchSpec(provider, { prompt: "x" })).rejects.toBeInstanceOf(ResearchError);
  });

  it("rejects an empty prompt", async () => {
    await expect(generateResearchSpec(stubProvider("{}"), { prompt: "   " })).rejects.toMatchObject({ code: "generation_failed" });
  });
});

describe("research export", () => {
  it("exports canonical Markdown: a cited report with [n] markers and a numbered Sources section", async () => {
    const spec = normalizeResearchSpec(SAMPLE_RESEARCH);
    const md = researchSpecToMarkdown(spec);
    expect(md.startsWith("# Competitive Landscape")).toBe(true);
    expect(md).toContain("## Executive summary");
    expect(md).toContain("## 1. Market structure");
    expect(md).toContain("[1][2]");
    expect(md).toContain("## Sources");
    expect(md).toContain("1. [State of Agent Platforms 2026](https://example.com/state-2026)");
    expect(md).toContain("3. [Agent Benchmark Tracker](https://example.com/bench)");

    const out = await exportResearch(spec, "md");
    expect(out.mime).toContain("text/markdown");
    expect(out.filename).toBe("competitive-landscape-for-ai-agent-frameworks-in-2026.md");
    expect(new TextDecoder().decode(out.bytes)).toBe(md);
  });

  it("exports self-contained HTML", async () => {
    const out = await exportResearch(normalizeResearchSpec(SAMPLE_RESEARCH), "html");
    expect(out.mime).toContain("text/html");
    expect(new TextDecoder().decode(out.bytes).startsWith("<!doctype html>")).toBe(true);
  });

  it("throws unsupported_format for pdf without an injected renderer, but works with one", async () => {
    const spec = normalizeResearchSpec(SAMPLE_RESEARCH);
    await expect(exportResearch(spec, "pdf")).rejects.toMatchObject({ code: "unsupported_format" });
    const out = await exportResearch(spec, "pdf", { htmlToPdf: async () => new Uint8Array([37, 80, 68, 70]) });
    expect(out.mime).toBe("application/pdf");
    expect(out.filename.endsWith(".pdf")).toBe(true);
  });

  it("rejects an unknown export format", async () => {
    await expect(exportResearch(normalizeResearchSpec(SAMPLE_RESEARCH), "docx")).rejects.toMatchObject({ code: "unsupported_format" });
  });

  it("slugifies titles safely", () => {
    expect(slugify("Hello, World! 2026")).toBe("hello-world-2026");
    expect(slugify("///")).toBe("research-report");
  });
});

describe("research generator (DeliverableGenerator adapter)", () => {
  it("maps options, generates via the injected gemini port, renders, and exports", async () => {
    expect(researchGenerator.kind).toBe("research");
    const gemini = stubProvider(JSON.stringify(SAMPLE_RESEARCH));
    const { title, spec } = await researchGenerator.generate(
      { prompt: "landscape", options: { focus: "enterprise", depth: "Skeptical", sections: 4 } },
      { gemini }
    );
    expect(title).toContain("AI Agent Frameworks");
    expect(spec.sections.length).toBe(3);

    const html = researchGenerator.render(spec, { theme: "light" });
    expect(html.startsWith("<!doctype html>")).toBe(true);

    const md = await researchGenerator.export!(spec, "md");
    expect(md.mime).toContain("text/markdown");
  });

  it("maps a free-form options bag onto typed input fields", () => {
    const input = researchInputFromOptions("brief", { angle: "cost", tone: "Executive", audience: "CTOs", sections: "5" });
    expect(input).toMatchObject({ prompt: "brief", focus: "cost", depth: "Executive", audience: "CTOs", sections: 5 });
  });
});

describe("research sources", () => {
  const report = (sources: object[], text = "Text.") => ({
    title: "R",
    question: "Q",
    summary: text,
    sections: [{ heading: "H", summary: text, findings: [{ claim: "C", detail: text, sources }] }],
    sources
  });
  const input = {
    prompt: "What changed? See https://www.example.org/report-2025/ and the Annual\nReport of the club.",
    source: "Jahresbericht 2025: https://example.org/a?b=1. Die 会議録 liegt bei."
  };
  const titles = (sources: object[], given: object = input): string[] =>
    normalizeResearchSpec(report(sources), { input: given as typeof input }).sources.map((s) => `${s.title}|${s.url ?? "-"}`);

  it("keeps a source whose link was given, however it is written", () => {
    expect(titles([{ title: "A", url: "http://example.org/report-2025" }, { title: "B", url: "https://example.org/a?b=1" }])).toEqual([
      "A|http://example.org/report-2025",
      "B|https://example.org/a?b=1"
    ]);
  });

  it("drops a link that only looks like a given one, and one from memory", () => {
    const made = ["https://example.org/report", "https://example.org", "https://example.org/a?b=12", "https://sub.example.org/report-2025", "https://reports.test/outlook"];
    const spec = normalizeResearchSpec(report(made.map((url, i) => ({ title: `Outlook ${i}`, url }))), { input });
    expect(spec.sources).toEqual([]);
    expect(spec.sections[0]!.findings[0]!.sources).toBeUndefined();
    expect(spec.missing).toEqual(["sources"]);
    expect(spec.leftOut).toEqual(["5 sources that nobody gave"]);
    expect(renderResearchHtml(spec)).toContain("Not given: sources.");
  });

  it("keeps a given title without the link that was added to it, in any script", () => {
    expect(titles([{ title: "Annual Report", url: "https://made.test/x" }, { title: "会議録" }, { title: "Jahresbericht" }, { title: "Report Annual" }])).toEqual([
      "Annual Report|-",
      "会議録|-",
      "Jahresbericht|-"
    ]);
  });

  it("cites the source text itself only when there is one", () => {
    expect(titles([{ title: "Source text" }])).toEqual(["Source text|-"]);
    expect(titles([{ title: "Source text" }], { prompt: "What changed?" })).toEqual([]);
  });

  it("takes a link that nobody gave out of the text and keeps its words", () => {
    const text = "See [the plan](https://made.test/plan) and [the page](https://example.org/a?b=1).";
    const spec = normalizeResearchSpec(report([], text), { input });
    const cleaned = "See the plan and [the page](https://example.org/a?b=1).";
    expect([spec.summary, spec.sections[0]!.summary, spec.sections[0]!.findings[0]!.detail]).toEqual([cleaned, cleaned, cleaned]);
  });

  it("leaves an example, and a report that the caller wrote, as they are", () => {
    const made = [{ title: "Outlook", url: "https://reports.test/outlook" }];
    expect(titles(made, { prompt: "an example report", example: true })).toHaveLength(1);
    expect(normalizeResearchSpec(report(made)).sources).toHaveLength(1);
    expect(normalizeResearchSpec(report([])).missing).toBeUndefined();
  });
});
