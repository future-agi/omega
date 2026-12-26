import { describe, expect, it } from "vitest";

import type { ModelRequest, ModelResponse } from "../../../types.js";
import type { GeminiPort } from "../types.js";
import { siteContentId, canonicalizeSiteSpec } from "./content-id.js";
import { SiteError } from "./errors.js";
import { extractJsonObject, generateSiteSpec, siteGenerator } from "./generator.js";
import { MAX_FEATURES, normalizeSiteSpec, sectionDomId } from "./normalize.js";
import { renderSiteHtml } from "./render.js";
import { SITE_PALETTE_PRESETS } from "./themes.js";
import { SITE_SPEC_VERSION, type SiteSpec } from "./types.js";

/** A stub provider that returns a fixed body — hermetic, no network. */
function stubProvider(body: string): GeminiPort {
  return {
    id: "stub:test",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return { content: body };
    }
  };
}

/** A realistic, deliberately-messy model output (string CTA, a bare-string feature, no footer, no nav). */
const SAMPLE = {
  name: "Drift Coffee",
  tagline: "A weekend coffee pop-up",
  theme: { preset: "sunset", mode: "light" },
  pages: [
    {
      path: "/",
      sections: [
        {
          kind: "hero",
          eyebrow: "Sat & Sun · 8–1",
          headline: "Your new favorite morning",
          subhead: "Small-batch espresso from a bright little cart.",
          primaryCta: "Find us this weekend",
          highlights: ["Open Sat & Sun", "No booking needed"]
        },
        {
          kind: "features",
          title: "Why people come back",
          features: [
            { icon: "☕", title: "Single-origin", description: "Rotating beans, dialed in each morning." },
            { icon: "🥐", title: "Fresh bakes", description: "Croissants from the bakery two doors down." },
            "Friendly baristas"
          ]
        },
        { kind: "gallery", title: "On the counter", items: [{ title: "Cortado", caption: "silky" }, { title: "Cold brew" }] },
        { kind: "cta", title: "See you Saturday", subtitle: "We roll in at 8am.", cta: { label: "Get directions", href: "#" } }
      ]
    }
  ]
};

describe("site normalize", () => {
  it("produces a versioned, hero-first, footer-last, well-formed spec with derived nav", () => {
    const spec = normalizeSiteSpec(SAMPLE, { input: { prompt: "coffee pop-up" }, generator: "stub:test" });
    expect(spec.version).toBe(SITE_SPEC_VERSION);
    const home = spec.pages[0]!;
    expect(home.path).toBe("/");
    expect(home.sections[0]!.kind).toBe("hero");
    expect(home.sections.at(-1)!.kind).toBe("footer");
    // theme resolved to a concrete palette (no external theme dependency)
    expect(spec.theme.preset).toBe("sunset");
    expect(spec.theme.palette.background).toMatch(/^#|rgb/);
    // string CTA + bare-string feature are coerced, not dropped
    const hero = home.sections[0]!;
    expect(hero.kind === "hero" && hero.primaryCta?.label).toBe("Find us this weekend");
    const features = home.sections.find((s) => s.kind === "features")!;
    expect(features.kind === "features" && features.features.length).toBe(3);
    // nav is derived from the titled sections when the model omits it
    expect(spec.nav.length).toBeGreaterThanOrEqual(2);
    expect(spec.nav.map((n) => n.href)).toContain(`#${sectionDomId(0, 1)}`);
  });

  it("injects a hero + footer when the model gives only a bare section, and resolves every preset", () => {
    const spec = normalizeSiteSpec({ name: "Bare", pages: [{ path: "/", sections: [{ kind: "text", body: "hi" }] }] });
    expect(spec.pages[0]!.sections[0]!.kind).toBe("hero");
    expect(spec.pages[0]!.sections.at(-1)!.kind).toBe("footer");
    for (const preset of SITE_PALETTE_PRESETS) {
      const s = normalizeSiteSpec({ name: "x", theme: { preset }, pages: [] });
      expect(s.theme.preset).toBe(preset);
    }
  });

  it("adds no card of its own to a feature section without cards", () => {
    const spec = normalizeSiteSpec({ name: "Shop", sections: [{ kind: "features", title: "Why us" }] });
    expect(spec.pages[0]!.sections.find((section) => section.kind === "features")).toEqual({ kind: "features", title: "Why us", features: [] });
  });

  it("tolerates a flattened site (sections at the top level, no pages wrapper) and clamps oversized grids", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ title: `f${i}`, description: "d" }));
    const spec = normalizeSiteSpec({ name: "Flat", sections: [{ kind: "features", features: many }] });
    expect(spec.pages).toHaveLength(1);
    const features = spec.pages[0]!.sections.find((s) => s.kind === "features")!;
    expect(features.kind === "features" && features.features.length).toBeLessThanOrEqual(MAX_FEATURES);
  });
});

describe("site generation (injected provider)", () => {
  it("extracts JSON from a fenced, prose-wrapped model response", async () => {
    const body = `Sure! Here is your site:\n\`\`\`json\n${JSON.stringify(SAMPLE)}\n\`\`\`\nEnjoy.`;
    const spec = await generateSiteSpec(stubProvider(body), { prompt: "a weekend coffee pop-up" });
    expect(spec.name).toBe("Drift Coffee");
    expect(spec.metadata?.generator).toBe("stub:test");
    expect(spec.metadata?.prompt).toBe("a weekend coffee pop-up");
  });

  it("throws generation_failed when the model returns no JSON object", async () => {
    await expect(generateSiteSpec(stubProvider("no json here"), { prompt: "x" })).rejects.toBeInstanceOf(SiteError);
  });

  it("extractJsonObject finds the first balanced object", () => {
    expect(extractJsonObject('prefix {"a":1} suffix')).toEqual({ a: 1 });
    expect(extractJsonObject("nothing")).toBeUndefined();
  });
});

describe("site render (pure, self-contained, both themes)", () => {
  const spec = normalizeSiteSpec(SAMPLE);

  it("renders a real, self-contained, responsive HTML site with both theme blocks", () => {
    const html = renderSiteHtml(spec);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    // real content is present
    expect(html).toContain("Your new favorite morning");
    expect(html).toContain("Single-origin");
    expect(html).toContain("On the counter");
    // both light + dark palettes are emitted inline (live toggle works offline)
    expect(html).toContain(':root[data-theme="dark"]');
    expect(html).toContain('class="theme-toggle"');
    // responsive + self-contained: has a media query, and no external network references
    expect(html).toContain("@media");
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toContain("<link");
  });

  it("HTML-escapes untrusted model copy (no injected markup)", () => {
    const evil = normalizeSiteSpec({ name: "x", pages: [{ path: "/", sections: [{ kind: "hero", headline: "<script>alert(1)</script>" }] }] });
    const html = renderSiteHtml(evil);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("is a pure function of the spec (identical bytes across renders) and honors the initial theme", () => {
    expect(renderSiteHtml(spec)).toBe(renderSiteHtml(spec));
    expect(renderSiteHtml(spec, { theme: "dark" })).toContain('data-theme="dark"');
    expect(renderSiteHtml(spec, { theme: "light" })).toContain('data-theme="light"');
  });
});

describe("siteGenerator (framework surface)", () => {
  it("generates via the injected gemini, titles the artifact, and yields a multi-section site", async () => {
    const result = await siteGenerator.generate(
      { prompt: "a weekend coffee pop-up", options: { preset: "sunset", mode: "light" } },
      { gemini: stubProvider(JSON.stringify(SAMPLE)) }
    );
    expect(result.title).toBe("Drift Coffee");
    const kinds = result.spec.pages[0]!.sections.map((s) => s.kind);
    expect(kinds).toContain("hero");
    expect(kinds).toContain("features");
    expect(kinds).toContain("footer");
    expect(new Set(kinds).size).toBeGreaterThanOrEqual(4);
  });

  it("exports the site bundle as html and rejects an unsupported format", async () => {
    const spec = normalizeSiteSpec(SAMPLE) as SiteSpec;
    const out = await siteGenerator.export!(spec, "html");
    expect(out.mime).toContain("text/html");
    expect(out.filename).toBe("drift-coffee.html");
    expect(new TextDecoder().decode(out.bytes)).toBe(renderSiteHtml(spec));
    await expect(siteGenerator.export!(spec, "pdf")).rejects.toBeInstanceOf(SiteError);
  });
});

describe("content addressing (the provable edge)", () => {
  it("is deterministic for identical spec content and changes when the content changes", () => {
    const a = normalizeSiteSpec(SAMPLE);
    const b = normalizeSiteSpec(SAMPLE);
    expect(canonicalizeSiteSpec(a)).toBe(canonicalizeSiteSpec(b));
    expect(siteContentId(a)).toBe(siteContentId(b));
    expect(siteContentId(a)).toMatch(/^sha256-[0-9a-f]{64}$/);
    const changed = normalizeSiteSpec({ ...SAMPLE, name: "Other Coffee" });
    expect(siteContentId(changed)).not.toBe(siteContentId(a));
  });
});
