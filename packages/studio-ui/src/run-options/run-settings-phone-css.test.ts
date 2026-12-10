// Run settings on a phone, read from the stylesheet as written (jsdom draws no layout; e2e/pq-picker-reload.spec.ts measures it in Chromium at
// 390x844): the select for a busy conversation stays inside the dialog, and the sheet's controls are at least 44 px high.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

interface Rule { readonly media: string | undefined; readonly selectors: readonly string[]; readonly declarations: ReadonlyMap<string, string> }

function rulesOf(file: string): Rule[] {
  const text = readFileSync(path.join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const found: Rule[] = [];
  const walk = (body: string, media: string | undefined) => {
    let at = 0;
    for (;;) {
      const open = body.indexOf("{", at);
      if (open < 0) return;
      let depth = 1, end = open + 1;
      while (depth > 0 && end < body.length) { if (body[end] === "{") depth += 1; else if (body[end] === "}") depth -= 1; end += 1; }
      const prelude = squeeze(body.slice(at, open));
      const inner = body.slice(open + 1, end - 1);
      if (prelude.startsWith("@media")) walk(inner, squeeze(prelude.slice("@media".length)));
      else if (!prelude.startsWith("@")) {
        const declarations = new Map<string, string>();
        for (const part of inner.split(";")) {
          const colon = part.indexOf(":");
          if (colon > 0) declarations.set(squeeze(part.slice(0, colon)), squeeze(part.slice(colon + 1)));
        }
        found.push({ media, selectors: prelude.split(",").map(squeeze), declarations });
      }
      at = end;
    }
  };
  walk(text, undefined);
  return found;
}

const PHONE = "(max-width: 599px)";
/** The value on a phone for the sheet's selects (or inputs): the last rule, in the open or in the phone's media, that sets it. */
function onPhone(kind: "select" | "input", property: string): string | undefined {
  let found: string | undefined;
  for (const file of ["run-options/run-options.css", "projects/projects.css"]) {
    for (const rule of rulesOf(file)) {
      if (rule.media !== undefined && rule.media !== PHONE) continue;
      const reaches = rule.selectors.some((selector) => selector.startsWith(".run-options") && new RegExp(`(^|[ >])${kind}$|\\b${kind}\\b`).test(selector));
      if (reaches && rule.declarations.has(property)) found = rule.declarations.get(property);
    }
  }
  return found;
}
const px = (text: string | undefined): number => (text !== undefined && /^[0-9.]+px$/.test(text) ? Number.parseFloat(text) : 0);

describe("Run settings at 390 px", () => {
  it("keeps the busy-conversation select inside the dialog with a max-width of 100%", () => {
    expect(onPhone("select", "max-width")).toBe("100%");
  });
  it("lets the select shrink inside its grid row instead of widening the dialog", () => {
    const minWidth = onPhone("select", "min-width");
    expect(minWidth === "0" || minWidth === "0px", `min-width of the select is ${minWidth}`).toBe(true);
  });
  it("makes the sheet's selects at least 44 px high", () => {
    const height = Math.max(px(onPhone("select", "min-height")), px(onPhone("select", "height")));
    expect(height).toBeGreaterThanOrEqual(44);
  });
  it("makes the sheet's text inputs at least 44 px high", () => {
    const height = Math.max(px(onPhone("input", "min-height")), px(onPhone("input", "height")));
    expect(height).toBeGreaterThanOrEqual(44);
  });
});
