/**
 * @module blocks/directives/model-view
 *
 * "What the model sees" (A4 E6, DP-09): an output block that a page's test prints from
 * the request the model received (the wire-replay capture, `handle.requests[n].view`),
 * so a reader sees the exact system prompt, tool schemas, recalled memory and packed
 * context the model was given.
 *
 *   <!-- model-view -->
 *   <!-- output-of: node --import tsx examples/docs/components/agents-model-view.ts -->
 *   ```text
 *   system: …
 *   ```
 *
 * The directive goes ABOVE the `output-of` marker (spec 4.4 rule 1: a marker stays the
 * last line before its fence), so scripts/check-doc-outputs.mjs keeps re-running the
 * command and comparing its output as for any output block. On GitHub both comments
 * vanish and a code block is left.
 *
 * On the site the fence renders through the normal code block, as the output block the
 * marker makes it (blocks/code-output.mjs, highlight/_frame.mjs), inside a figure whose
 * caption says where the text came from. This module only wraps it.
 *
 * Fails the build: an attribute, no `output-of` marker directly below (blank lines
 * allowed), or no `text`/`console` fence under that marker.
 */

import { escapeHtml } from "../../lib/html.mjs";
import { block as codeBlock, fenceOpener } from "../code.mjs";
import { checkAttributes, directiveError } from "../_directive.mjs";

const OUTPUT_OF = /^\s*<!--\s*output-of:\s*(.*?)\s*-->\s*$/;
const OUTPUT_LANGUAGES = new Set(["text", "console"]);

export const CAPTION = { title: "What the model sees", note: "captured from the scripted model in CI" };

const skipBlank = (lines, at) => {
  while (at < lines.length && lines[at].trim() === "") at += 1;
  return at;
};

export const directive = {
  names: ["model-view"],
  read(ctx, parsed) {
    const { lines, index } = ctx;
    checkAttributes(ctx, parsed, []);
    const markerAt = skipBlank(lines, index + 1);
    const marker = OUTPUT_OF.exec(lines[markerAt] ?? "");
    if (!marker) throw directiveError(ctx, "<!-- model-view --> goes directly above an <!-- output-of: … --> marker and its fence");
    const fenceAt = skipBlank(lines, markerAt + 1);
    const fence = fenceOpener(lines[fenceAt] ?? "");
    if (!fence || !OUTPUT_LANGUAGES.has(fence.language)) {
      throw directiveError(ctx, "<!-- model-view --> needs a text or console fence under its output-of marker");
    }
    const provenance = [...(ctx.provenance ?? []), { kind: "output-of", target: marker[1], href: null }];
    const rendered = codeBlock.read({ ...ctx, index: fenceAt, line: lines[fenceAt], provenance });
    const caption =
      `<figcaption class="model-view-caption"><span class="model-view-title">${escapeHtml(CAPTION.title)}</span>` +
      ` · ${escapeHtml(CAPTION.note)}</figcaption>`;
    return { html: `<figure class="model-view">${caption}${rendered.html}</figure>`, next: rendered.next };
  }
};
