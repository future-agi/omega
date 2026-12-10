import { describe, expect, it } from "vitest";

import type { ModelProvider, ModelRequest, ModelResponse } from "../../../types.js";
import { DeckError } from "./errors.js";
import { normalizeDeckSpec, MAX_DECK_SLIDES, MIN_DECK_SLIDES } from "./normalize.js";
import { renderDeckHtml } from "./render.js";
import { extractJsonObject, generateDeckSpec } from "./spec.js";
import { deckGenerator, deckInputFromOptions } from "./generator.js";
import { DECK_SPEC_VERSION } from "./types.js";
import { resolveDeckTheme } from "./themes.js";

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

const SAMPLE_DECK = {
  title: "Observability for Agents",
  subtitle: "See what your agents actually do",
  theme: { preset: "future", mode: "dark" },
  slides: [
    { layout: "title", title: "Observability for Agents", subtitle: "Ship agents you can trust" },
    {
      layout: "two-column",
      title: "The problem and the shift",
      sections: [
        { heading: "Today", bullets: [{ emphasis: "Blind", text: "teams ship agents with no eval loop" }, "failures surface in production"] },
        { heading: "The shift", bullets: ["evals become first-class", { text: "every run is receipted", bold: true }] }
      ]
    },
    { layout: "metrics", title: "Traction", metrics: [{ value: "3.2x", label: "faster debugging" }, { value: "$1.4M", label: "ARR" }] },
    { layout: "roadmap", title: "Where we go", roadmap: [{ marker: "Now", title: "Eval kernel" }, { marker: "Q3", title: "Marketplace" }] },
    { layout: "closing", title: "Let's build", subtitle: "hello@omega.dev" }
  ]
};

describe("deck normalize", () => {
  it("produces a versioned, cover-first, closing-last, well-formed spec", () => {
    const spec = normalizeDeckSpec(SAMPLE_DECK);
    expect(spec.version).toBe(DECK_SPEC_VERSION);
    expect(spec.slides[0]!.layout).toBe("title");
    expect(spec.slides[spec.slides.length - 1]!.layout).toBe("closing");
    expect(spec.slides.map((s) => s.id)).toEqual(spec.slides.map((_, i) => `s${i + 1}`));
    const cols = spec.slides.find((s) => s.layout === "two-column");
    expect(cols?.sections?.length).toBe(2);
    expect(cols?.sections?.[0]?.bullets?.[0]?.emphasis).toBe("Blind");
  });

  it("injects a cover + closing when the model omits them, and enforces the slide floor", () => {
    const spec = normalizeDeckSpec({ title: "Tiny", slides: [{ layout: "bullets", title: "One", bullets: ["a", "b", "c"] }] });
    expect(spec.slides.length).toBeGreaterThanOrEqual(MIN_DECK_SLIDES);
    expect(spec.slides[0]!.layout).toBe("title");
    expect(spec.slides.at(-1)!.layout).toBe("closing");
  });

  it("clamps an over-long deck to the max while keeping the cover and closing", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ layout: "bullets", title: `S${i}`, bullets: ["x", "y", "z"] }));
    const spec = normalizeDeckSpec({ title: "Big", slides: many });
    expect(spec.slides.length).toBe(MAX_DECK_SLIDES);
    expect(spec.slides[0]!.layout).toBe("title");
    expect(spec.slides.at(-1)!.layout).toBe("closing");
  });

  it("resolves a preset from a free-text style hint and honors a forced mode", () => {
    const spec = normalizeDeckSpec({ title: "T", slides: [] }, { input: { prompt: "p", style: "Bold and confident", mode: "light" } });
    expect(spec.theme.preset).toBe("bold");
    expect(spec.theme.mode).toBe("light");
    expect(spec.theme.palette.background).toBe(resolveDeckTheme("bold", "light").palette.background);
  });
});

describe("deck render", () => {
  it("is a pure function: identical spec -> byte-identical HTML", () => {
    const spec = normalizeDeckSpec(SAMPLE_DECK);
    expect(renderDeckHtml(spec)).toBe(renderDeckHtml(spec));
  });

  it("emits a self-contained document with no external resource references", () => {
    const html = renderDeckHtml(normalizeDeckSpec(SAMPLE_DECK));
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).toContain("<script>");
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toContain("<link");
    expect(html).not.toContain("src=");
  });

  it("renders each layout's signature markup (metrics tiles, roadmap phases, columns)", () => {
    const html = renderDeckHtml(normalizeDeckSpec(SAMPLE_DECK));
    expect(html).toContain('data-layout="metrics"');
    expect(html).toContain('class="metric"');
    expect(html).toContain('class="phase"');
    expect(html).toContain('class="cols"');
    expect(html).toContain("3.2x");
  });

  it("HTML-escapes untrusted spec content (no injection)", () => {
    const spec = normalizeDeckSpec({ title: "<script>alert(1)</script>", slides: [{ layout: "bullets", title: "x", bullets: ["<img src=x onerror=alert(2)>"] }] });
    const html = renderDeckHtml(spec);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("deck spec generation (stub provider)", () => {
  it("extracts a JSON object from a fenced / prose-wrapped response", () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('Sure! Here is your deck:\n{"title":"X","slides":[]}\ndone')).toMatchObject({ title: "X" });
    expect(extractJsonObject("no json here")).toBeUndefined();
  });

  it("generates + normalizes a spec from a model body", async () => {
    const spec = await generateDeckSpec(stubProvider(JSON.stringify(SAMPLE_DECK)), { prompt: "observability for agents" });
    expect(spec.slides.length).toBeGreaterThanOrEqual(MIN_DECK_SLIDES);
    expect(spec.metadata?.generator).toBe("stub:test");
  });

  it("throws generation_failed when the model returns no JSON object", async () => {
    await expect(generateDeckSpec(stubProvider("I cannot do that."), { prompt: "x" })).rejects.toBeInstanceOf(DeckError);
  });
});

describe("deckGenerator (framework DeliverableGenerator plugin)", () => {
  it("has kind 'deck' and generates { title, spec } from a prompt via the injected gemini provider", async () => {
    const result = await deckGenerator.generate({ prompt: "a Series A pitch", options: { slideCount: 9, style: "Bold" } }, { gemini: stubProvider(JSON.stringify(SAMPLE_DECK)) });
    expect(deckGenerator.kind).toBe("deck");
    expect(result.title).toBe(result.spec.title);
    expect(result.spec.slides.length).toBeGreaterThanOrEqual(MIN_DECK_SLIDES);
  });

  it("maps the framework options bag onto the typed deck input", () => {
    const input = deckInputFromOptions("topic", { slideCount: 12, preset: "bold", mode: "light", style: "Playful", audience: "investors" });
    expect(input).toMatchObject({ prompt: "topic", slideCount: 12, preset: "bold", mode: "light", style: "Playful", audience: "investors" });
  });

  it("render(spec) returns self-contained HTML; the theme opt overrides the start mode", () => {
    const spec = normalizeDeckSpec({ ...SAMPLE_DECK, theme: { preset: "future", mode: "dark" } });
    const light = deckGenerator.render(spec, { theme: "light" });
    expect(light.startsWith("<!doctype html>")).toBe(true);
    // the light palette background is stamped on <html> as the start theme
    expect(light).toContain(resolveDeckTheme("future", "light").palette.background);
  });

  it("export('html') returns the rendered deck bytes; an unsupported format throws typed", async () => {
    const spec = normalizeDeckSpec(SAMPLE_DECK);
    expect(deckGenerator.export).toBeDefined();
    const out = await deckGenerator.export!(spec, "html");
    expect(out.mime).toContain("text/html");
    expect(out.filename).toMatch(/\.html$/);
    expect(new TextDecoder().decode(out.bytes)).toBe(renderDeckHtml(spec));
    await expect(deckGenerator.export!(spec, "pdf")).rejects.toBeInstanceOf(DeckError);
  });
});
