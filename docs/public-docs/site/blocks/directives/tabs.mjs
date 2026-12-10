/**
 * @module blocks/directives/tabs
 *
 * Tabs and code groups (spec 4.1):
 *
 *   <!-- tabs sync=run -->
 *   <!-- tab: No API key -->
 *   <!-- verified-by: examples/cookbook/01-first-agent/index.test.mjs -->
 *   ```bash
 *   node examples/cookbook/01-first-agent/index.mjs
 *   ```
 *   <!-- tab: Vertex AI -->
 *   …
 *   <!-- /tabs -->
 *
 * On GitHub the panels read in sequence. On the site they become ARIA tabs. Each panel
 * is rendered as nested Markdown, so a provenance marker directly above a fence inside a
 * panel still captions that fence (spec 4.4 rule 1: directives go ABOVE markers).
 *
 * `sync=<group>`: every tab group with the same group name switches together, and the
 * client script remembers the choice. When every panel is exactly one code block, the
 * group gets `tabs-code`, and the tab bar sits in the code frame.
 *
 * The HTML works without the client script: the tab bar starts `hidden` and each panel
 * shows its label, so every panel reads in sequence. The script un-hides the bar, marks
 * the group `ready` (the stylesheet then hides the labels), shows one panel, and opens
 * the panel a `#hash` points into. Tab and panel ids contain capitals, which heading ids
 * (always lower case) never do, so they cannot collide with an anchor.
 *
 * Fails the build: a missing `<!-- /tabs -->`, a `<!-- tab: -->` outside a group, text
 * before the first tab, an empty or repeated label, and a provenance marker left as the
 * last line of a panel (it would caption nothing).
 */

import { escapeHtml } from "../../lib/html.mjs";
import { fenceOpener, isFenceCloser } from "../code.mjs";
import { checkAttributes, contentLines, directiveError, findClose, isProvenanceMarker, parseDirective, scan } from "../_directive.mjs";

/** Whether a panel is exactly one fenced code block (markers above it allowed). */
function isOneCodeBlock(lines) {
  const content = contentLines(lines);
  const fence = content.length >= 2 ? fenceOpener(content[0]) : null;
  if (!fence || !isFenceCloser(content.at(-1), fence)) return false;
  return content.slice(1, -1).every((line) => !isFenceCloser(line, fence));
}

export const directive = {
  names: ["tabs", "tab"],
  read(ctx, parsed) {
    const { lines, index, state, renderBlocks } = ctx;
    if (parsed.name === "tab") {
      throw directiveError(ctx, `<!-- tab: ${parsed.text} --> is not inside a <!-- tabs --> … <!-- /tabs --> group`);
    }
    const { sync } = checkAttributes(ctx, parsed, ["sync"]);
    const close = findClose(lines, index, "tabs");
    if (close < 0) throw directiveError(ctx, "<!-- tabs --> has no <!-- /tabs --> below it");

    const panels = [];
    scan(lines, index + 1, close, (at, line, depth) => {
      const marker = depth === 0 ? parseDirective(line) : null;
      if (marker && marker.name === "tab" && !marker.closing) {
        panels.push({ label: marker.text, marker: at, from: at + 1, to: close });
        if (panels.length > 1) panels[panels.length - 2].to = at;
      }
      return false;
    });
    if (panels.length === 0) throw directiveError(ctx, "<!-- tabs --> holds no <!-- tab: Label --> panels");
    const before = lines.slice(index + 1, panels[0].marker).find((line) => line.trim() !== "");
    if (before !== undefined) {
      throw directiveError(ctx, `<!-- tabs --> must start with <!-- tab: Label -->, not ${JSON.stringify(before.trim())}`);
    }

    const seen = new Set();
    for (const panel of panels) {
      if (panel.label === "") throw directiveError(ctx, "a <!-- tab: --> has no label");
      if (seen.has(panel.label)) throw directiveError(ctx, `two tabs in one group are labelled "${panel.label}"`);
      seen.add(panel.label);
      panel.lines = lines.slice(panel.from, panel.to);
      const last = panel.lines.filter((line) => line.trim() !== "").at(-1);
      if (last && isProvenanceMarker(last)) {
        throw directiveError(ctx, `the tab "${panel.label}" ends with ${last.trim()}, which captions nothing: put markers directly above their fence`);
      }
    }

    state.tabGroups = (state.tabGroups ?? 0) + 1;
    const id = (kind, position) => `${kind}-${state.tabGroups}-${position + 1}`;
    const code = panels.every((panel) => isOneCodeBlock(panel.lines));
    const buttons = panels
      .map(
        (panel, position) =>
          `<button type="button" role="tab" id="${id("Tab", position)}" aria-controls="${id("Panel", position)}" ` +
          `aria-selected="${position === 0}" tabindex="${position === 0 ? 0 : -1}">${escapeHtml(panel.label)}</button>`
      )
      .join("");
    const bodies = panels
      .map(
        (panel, position) =>
          `<div class="tab-panel" role="tabpanel" id="${id("Panel", position)}" aria-labelledby="${id("Tab", position)}" tabindex="0">` +
          `<p class="tab-label">${escapeHtml(panel.label)}</p>${renderBlocks(panel.lines)}</div>`
      )
      .join("");
    const html =
      `<div class="tabs${code ? " tabs-code" : ""}"${sync ? ` data-sync="${escapeHtml(sync)}"` : ""}>` +
      `<div class="tab-list" role="tablist" hidden>${buttons}</div>${bodies}</div>`;
    return { html, next: close + 1 };
  }
};
