// The caller popover's "Everything you can and can't do" disclosure (<details class="caller-abilities">) shows its open/closed
// marker at every width: on a phone (max-width: 599px) its summary keeps the 44 px target but is not made a flex box, which drops
// the browser's disclosure marker, unless it draws one of its own. Reads theme/studio.css; what a browser draws is the e2e walk's.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "theme/studio.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The rules inside `@media (max-width: 599px)` blocks, as [selector, body] pairs. */
function phoneRules(): [string, string][] {
  const out: [string, string][] = [];
  for (const match of css.matchAll(/@media\s*\(max-width:\s*599px\)\s*\{/g)) {
    let depth = 1, end = match.index! + match[0].length;
    const start = end;
    while (depth > 0 && end < css.length) { const c = css[end++]; if (c === "{") depth += 1; else if (c === "}") depth -= 1; }
    for (const [, selector = "", body = ""] of css.slice(start, end - 1).matchAll(/([^{}]+)\{([^{}]*)\}/g)) out.push([selector.trim(), body]);
  }
  return out;
}
const targets = (selector: string, wanted: RegExp) => selector.split(",").some((part) => wanted.test(part.trim()));

describe("the caller abilities disclosure keeps its marker on a phone", () => {
  it("its phone summary keeps the 44 px target", () => {
    const sized = phoneRules().filter(([selector, body]) => targets(selector, /^\.caller-abilities\s*>\s*summary$/) && /min-height:\s*44px/.test(body));
    expect(sized.length).toBeGreaterThan(0);
  });

  it("its phone summary stays a list item (the browser's marker) or draws a marker of its own", () => {
    const rules = phoneRules();
    const displays = rules.filter(([selector]) => targets(selector, /^\.caller-abilities\s*>\s*summary$/))
      .flatMap(([, body]) => [...body.matchAll(/(?:^|;)\s*display:\s*([^;]+)/g)].map((m) => m[1]!.trim()));
    const ownMarker = [...rules, ...[...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m): [string, string] => [m[1]!.trim(), m[2]!])]
      .some(([selector, body]) => targets(selector, /^\.caller-abilities\s*>\s*summary::(before|marker)$/) && /content:\s*["'][^"']+["']/.test(body));
    expect(displays.every((display) => display === "list-item") || ownMarker, `phone summary display: ${displays.join(", ")}`).toBe(true);
  });
});
