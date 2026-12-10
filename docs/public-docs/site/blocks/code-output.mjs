/**
 * @module blocks/code-output
 *
 * The `output-of` marker of scripts/check-doc-outputs.mjs, which CI uses to re-run a
 * command and compare its output with the fence under the marker:
 *
 *   <!-- output-of: node examples/cookbook/01-first-agent/index.mjs -->
 *   ```text
 *   …
 *   ```
 *
 * The comment block (order 10) drops every comment that is not an `include` or
 * `verified-by` marker, so this block reads the marker first (order 9.5) and hands it
 * on as a provenance entry, stacked with any others, exactly as the comment block does.
 * blocks/code.mjs then draws the fence as an output block. Blank lines between the
 * marker and the fence are allowed, as the gate allows them.
 *
 * The entry has no `href`: the command is not a file, so nothing is resolved or
 * captioned, and a marker that loses its fence just vanishes, as on GitHub. The gate,
 * not the site, checks the command.
 */

const MARKER = /^\s*<!--\s*output-of:\s*(.*?)\s*-->\s*$/;

export const block = {
  name: "output-of",
  order: 9.5,
  read({ line, index, provenance }) {
    const marker = MARKER.exec(line);
    if (!marker) return null;
    return { html: null, next: index + 1, pending: [...(provenance ?? []), { kind: "output-of", target: marker[1], href: null }] };
  }
};
