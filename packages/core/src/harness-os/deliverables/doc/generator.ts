/**
 * @module harness-os/deliverables/doc/generator
 *
 * `docGenerator` — the document engine packaged as the framework's {@link DeliverableGenerator} (`kind: "doc"`),
 * the uniform plugin shape the {@link DeliverableRegistry} registers and the store drives. It is a thin adapter
 * over the engine's own modules: `generate` maps the framework's `{ prompt, options }` onto a
 * {@link DocGenerationInput} and calls `generateDocSpec`; `render` is the pure `renderDocHtml`; `export`
 * delegates to `exportDoc` (Markdown + HTML now, PDF when a headless renderer is injected).
 *
 * The `gemini` dependency is the house Vertex Gemini provider — the framework's `GeminiPort` resolves to a
 * `ModelProvider`, which is exactly what `generateDocSpec` drives. The framework wires this in with a single
 * `registry.register(docGenerator)`; the doc lane owns no registry/daemon/index edits.
 */

import { readFacts } from "../facts.js";
import type { DeliverableGenerator, GeminiPort } from "../types.js";
import { exportDoc, type DocExportDeps } from "./export.js";
import { generateDocSpec } from "./spec.js";
import { renderDocHtml } from "./render.js";
import type { DocGenerationInput, DocSpec } from "./types.js";

/** Map the framework's free-form `options` bag onto the typed {@link DocGenerationInput} fields. */
export function docInputFromOptions(prompt: string, options?: Record<string, unknown>): DocGenerationInput {
  const opts = options ?? {};
  const docType = str(opts.docType ?? opts.type);
  const tone = str(opts.tone ?? opts.style);
  const audience = str(opts.audience);
  const sections = num(opts.sections ?? opts.sectionCount);
  return {
    prompt,
    ...(docType !== undefined ? { docType } : {}),
    ...(tone !== undefined ? { tone } : {}),
    ...(audience !== undefined ? { audience } : {}),
    ...(sections !== undefined ? { sections } : {}),
    ...readFacts(opts)
  };
}

/** The document deliverable generator, registered into the framework under `kind: "doc"`. */
export const docGenerator: DeliverableGenerator<DocSpec> = {
  kind: "doc",

  async generate(input, deps: { gemini: GeminiPort }): Promise<{ title: string; spec: DocSpec }> {
    const request = docInputFromOptions(input.prompt, input.options);
    const spec = await generateDocSpec(deps.gemini, request);
    return { title: spec.title, spec };
  },

  render(spec: DocSpec, opts?: { theme?: "light" | "dark" }): string {
    return renderDocHtml(spec, opts?.theme !== undefined ? { theme: opts.theme } : {});
  },

  async export(spec: DocSpec, format: string): Promise<{ bytes: Uint8Array; mime: string; filename: string }> {
    return exportDoc(spec, format);
  }
};

/**
 * PDF-capable export for a document, used when the framework injects a headless-browser `htmlToPdf`. Kept
 * separate from the zero-dependency {@link docGenerator}.export so the plugin stays pure by default.
 */
export function exportDocWith(spec: DocSpec, format: string, deps: DocExportDeps): Promise<{ bytes: Uint8Array; mime: string; filename: string }> {
  return exportDoc(spec, format, deps);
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
