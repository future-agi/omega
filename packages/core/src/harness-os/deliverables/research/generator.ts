/**
 * @module harness-os/deliverables/research/generator
 *
 * `researchGenerator` — the research engine packaged as the framework's {@link DeliverableGenerator}
 * (`kind: "research"`), the uniform plugin shape the {@link DeliverableRegistry} registers and the store drives.
 * It is a thin adapter over the engine's own modules: `generate` maps the framework's `{ prompt, options }` onto
 * a {@link ResearchGenerationInput} and calls `generateResearchSpec`; `render` is the pure `renderResearchHtml`;
 * `export` delegates to `exportResearch` (Markdown + HTML now, PDF when a headless renderer is injected).
 *
 * The `gemini` dependency is the house Vertex Gemini provider — the framework's `GeminiPort` resolves to a
 * `ModelProvider`, which is exactly what `generateResearchSpec` drives. The framework wires this in with a single
 * `registry.register(researchGenerator)`; the research lane owns no registry/daemon/index edits.
 */

import { readFacts } from "../facts.js";
import type { DeliverableGenerator, GeminiPort } from "../types.js";
import { exportResearch, type ResearchExportDeps } from "./export.js";
import { generateResearchSpec } from "./spec.js";
import { renderResearchHtml } from "./render.js";
import type { ResearchGenerationInput, ResearchSpec } from "./types.js";

/** Map the framework's free-form `options` bag onto the typed {@link ResearchGenerationInput} fields. */
export function researchInputFromOptions(prompt: string, options?: Record<string, unknown>): ResearchGenerationInput {
  const opts = options ?? {};
  const focus = str(opts.focus ?? opts.angle);
  const audience = str(opts.audience);
  const depth = str(opts.depth ?? opts.tone ?? opts.stance);
  const sections = num(opts.sections ?? opts.sectionCount);
  return {
    prompt,
    ...(focus !== undefined ? { focus } : {}),
    ...(audience !== undefined ? { audience } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(sections !== undefined ? { sections } : {}),
    ...readFacts(opts)
  };
}

/** The research deliverable generator, registered into the framework under `kind: "research"`. */
export const researchGenerator: DeliverableGenerator<ResearchSpec> = {
  kind: "research",

  async generate(input, deps: { gemini: GeminiPort }): Promise<{ title: string; spec: ResearchSpec }> {
    const request = researchInputFromOptions(input.prompt, input.options);
    const spec = await generateResearchSpec(deps.gemini, request);
    return { title: spec.title, spec };
  },

  render(spec: ResearchSpec, opts?: { theme?: "light" | "dark" }): string {
    return renderResearchHtml(spec, opts?.theme !== undefined ? { theme: opts.theme } : {});
  },

  async export(spec: ResearchSpec, format: string): Promise<{ bytes: Uint8Array; mime: string; filename: string }> {
    return exportResearch(spec, format);
  }
};

/**
 * PDF-capable export for a report, used when the framework injects a headless-browser `htmlToPdf`. Kept separate
 * from the zero-dependency {@link researchGenerator}.export so the plugin stays pure by default.
 */
export function exportResearchWith(spec: ResearchSpec, format: string, deps: ResearchExportDeps): Promise<{ bytes: Uint8Array; mime: string; filename: string }> {
  return exportResearch(spec, format, deps);
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}
