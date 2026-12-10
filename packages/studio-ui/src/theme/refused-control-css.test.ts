// One refused-control look for every kind of control (theme/studio.css): a button, a link-style button, a text button, a
// transcript action (Edit, Retry), a menu item or a checkbox that is off (disabled, or aria-disabled so it keeps focus) is
// greyed in the muted colour with a not-allowed cursor and no hover highlight; it never reads as a live link (link colour,
// underline) or a filled primary button, and never as busy (a progress cursor). Its reason (.refused-note) sits on its own line.
// These read the stylesheet's top-level rules: what a browser draws is checked by the e2e walk.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "theme/studio.css"), "utf8");

interface Rule { readonly selectors: readonly string[]; readonly body: Record<string, string> }
/** The stylesheet's top-level rules (not inside @media), comments removed, in source order. */
function rules(source: string): Rule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf("{", at);
    if (open < 0) break;
    const head = text.slice(at, open).trim();
    let depth = 1, end = open + 1;
    while (depth > 0 && end < text.length) { const c = text[end++]; if (c === "{") depth += 1; else if (c === "}") depth -= 1; }
    if (!head.startsWith("@")) {
      const body: Record<string, string> = {};
      for (const part of text.slice(open + 1, end - 1).split(";")) {
        const colon = part.indexOf(":");
        if (colon > 0) body[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
      }
      out.push({ selectors: splitSelectors(head), body });
    }
    at = end;
  }
  return out;
}
/** A selector list split on its top-level commas (a comma inside :is() stays). */
function splitSelectors(head: string): string[] {
  const parts: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i < head.length; i += 1) {
    if (head[i] === "(") depth += 1; else if (head[i] === ")") depth -= 1;
    else if (head[i] === "," && depth === 0) { parts.push(head.slice(from, i).trim()); from = i + 1; }
  }
  parts.push(head.slice(from).trim());
  return parts;
}
/** What a control of `kind` in `state` gets from the rules whose selector names both, later rules winning (hover rules only when asked). */
function declared(kind: string, state: string, hover = false): Record<string, string> {
  const got: Record<string, string> = {};
  for (const rule of rules(css)) {
    if (rule.selectors.some((selector) => selector.includes(kind) && selector.includes(state) && selector.includes(":hover") === hover && !selector.includes(":not(:disabled)"))) {
      Object.assign(got, rule.body);
    }
  }
  return got;
}

const KINDS = [".button", ".link-button", ".text-button", ".chat-action", ".menu-item"] as const;
const STATES = [":disabled", '[aria-disabled="true"]'] as const;

describe("the one refused-control look", () => {
  for (const kind of KINDS) {
    for (const state of STATES) {
      it(`${kind}${state} is greyed with a not-allowed cursor and no hover highlight`, () => {
        const look = declared(kind, state);
        expect(look["cursor"], `${kind}${state} cursor`).toBe("not-allowed");
        expect(look["color"], `${kind}${state} colour`).toBe("var(--muted)");
        expect(look["text-decoration"], `${kind}${state} is not underlined like a live link`).toBe("none");
        const hover = declared(kind, state, true);
        expect(hover["background"] ?? hover["background-color"], `${kind}${state} hover`).toMatch(/^(none|transparent|var\(--surface\))$/);
      });
    }
  }

  it("a refused primary button is not drawn filled", () => {
    const look = declared(".button", ":disabled");
    expect(look["background"]).toBe("var(--surface)");
    expect(look["border-color"]).toBe("var(--border)");
    expect(look["opacity"] ?? "1").toBe("1");
  });

  it("a disabled checkbox and its label are greyed with a not-allowed cursor", () => {
    expect(declared('input[type="checkbox"]', ":disabled")["cursor"]).toBe("not-allowed");
    expect(declared("label:has(", ":disabled")["cursor"]).toBe("not-allowed");
  });

  it("a refused control's reason is its own line", () => {
    const note = rules(css).filter((rule) => rule.selectors.includes(".refused-note")).reduce<Record<string, string>>((all, rule) => ({ ...all, ...rule.body }), {});
    expect(note["display"]).toBe("block");
  });
});
