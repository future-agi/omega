/**
 * @module harness-os/deliverables/deck/generator
 *
 * The DECK plugin for the shared deliverable-artifact framework (see docs/programs/omega-roadmap/
 * ARTIFACT-FRAMEWORK.md + `../types.ts`). It reshapes the deck domain engine — Gemini-driven {@link DeckSpec}
 * generation (`./spec.ts`) + the pure, self-contained HTML renderer (`./render.ts`) — into the framework's
 * {@link DeliverableGenerator}`<DeckSpec>` contract with `kind: "deck"`. The framework lane owns the registry,
 * the content-addressed store (hash of `{kind, spec}` = the artifact id), the `/workspace/artifacts` routes,
 * the `create_deliverable` tool, and the ArtifactPanel; THIS module just plugs in: it exports
 * {@link deckGenerator}, which the framework registers via `registry.register(deckGenerator)`.
 *
 * `GeminiPort` is the existing house model path — the Vertex Gemini {@link ModelProvider} — reused, never a new
 * model dependency (the framework's `GeminiPort` IS `ModelProvider`).
 */

import { readFacts } from "../facts.js";
import type { DeliverableGenerator, GeminiPort } from "../types.js";
import { DeckError } from "./errors.js";
import { generateDeckSpec } from "./spec.js";
import { renderDeckHtml } from "./render.js";
import { deckToPptx } from "./pptx.js";
import type { DeckGenerationInput, DeckPalettePreset, DeckSpec } from "./types.js";

/** Export formats this plugin can produce today: a self-contained HTML deck and a native PowerPoint `.pptx`. */
export const DECK_EXPORT_FORMATS = ["html", "pptx"] as const;

/**
 * The deck deliverable generator — the single object the framework registers under `kind: "deck"`. Implements
 * the framework's {@link DeliverableGenerator} exactly so the registrar binds it with no adapter.
 */
export const deckGenerator: DeliverableGenerator<DeckSpec> = {
  kind: "deck",

  async generate(input, deps): Promise<{ title: string; spec: DeckSpec }> {
    const prompt = input.prompt?.trim();
    if (prompt === undefined || prompt.length === 0) {
      throw new DeckError("generation_failed", "A non-empty prompt is required to generate a deck.");
    }
    const spec = await generateDeckSpec(deps.gemini, deckInputFromOptions(prompt, input.options));
    return { title: spec.title, spec };
  },

  render(spec, opts): string {
    // `theme` overrides the deck's start mode; the rendered deck still carries a live in-deck toggle either way.
    const themed = opts?.theme !== undefined && opts.theme !== spec.theme.mode ? { ...spec, theme: { ...spec.theme, mode: opts.theme } } : spec;
    return renderDeckHtml(themed);
  },

  async export(spec, format): Promise<{ bytes: Uint8Array; mime: string; filename: string }> {
    const normalized = format.trim().toLowerCase();
    if (normalized === "html" || normalized === "") {
      return { bytes: new TextEncoder().encode(renderDeckHtml(spec)), mime: "text/html; charset=utf-8", filename: `${slugify(spec.title)}.html` };
    }
    if (normalized === "pptx") {
      // A REAL native PowerPoint package (OOXML), a PURE function of the spec → reproducible + verifiable.
      return {
        bytes: deckToPptx(spec),
        mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        filename: `${slugify(spec.title)}.pptx`
      };
    }
    // PDF needs a headless print pipeline — a later wave. Fail typed, never silent.
    throw new DeckError("invalid_spec", `Deck export format "${format}" is not supported yet (available: ${DECK_EXPORT_FORMATS.join(", ")}).`, {
      requested: format
    });
  }
};

/** Assert the plugin binds to the house Gemini port shape (compile-time only; erased at build). */
export type DeckGeminiPort = GeminiPort;

/** Map the framework's free-form `options` bag onto the typed {@link DeckGenerationInput}. */
export function deckInputFromOptions(prompt: string, options: Record<string, unknown> | undefined): DeckGenerationInput {
  const opts = options ?? {};
  const slideCount = typeof opts.slideCount === "number" && Number.isFinite(opts.slideCount) ? opts.slideCount : undefined;
  return {
    prompt,
    ...(slideCount !== undefined ? { slideCount } : {}),
    ...(typeof opts.preset === "string" ? { preset: opts.preset as DeckPalettePreset } : {}),
    ...(opts.mode === "dark" || opts.mode === "light" ? { mode: opts.mode } : {}),
    ...(typeof opts.style === "string" ? { style: opts.style } : {}),
    ...(typeof opts.audience === "string" ? { audience: opts.audience } : {}),
    ...readFacts(opts)
  };
}

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug.length > 0 ? slug : "deck";
}
