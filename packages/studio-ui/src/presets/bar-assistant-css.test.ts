// The assistant choice's layout, read from the stylesheets as written (jsdom draws no layout; Chromium at 1440x900 and 390x844
// shows it): on a phone the bar has a chip that names the chosen assistant with an ellipsis, and the select (own row, 44 px) and Make default
// beside it; the Assistants link is shown, and "New runs use" wraps whole; at any width the Chat | Graph toggle keeps its full width when the header wraps.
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
/** The value a declaration takes for a selector in a media condition (the last rule that sets it wins). */
function value(file: string, media: string | undefined, selector: string, property: string): string | undefined {
  let found: string | undefined;
  for (const rule of rulesOf(file)) if (rule.media === media && rule.selectors.includes(selector) && rule.declarations.has(property)) found = rule.declarations.get(property);
  return found;
}

describe("the assistant choice on a phone (inside the Run settings sheet)", () => {
  it("shows no chip at any width: the sheet's labelled select is the one control for it", () => {
    expect(value("presets/presets.css", undefined, ".preset-chip", "display")).toBe("none");
    expect(value("presets/presets.css", PHONE, ".run-settings-bar .preset-chip", "display")).toBe("none");
    expect(value("presets/presets.css", PHONE, ".preset-picker .preset-chip", "display")).toBeUndefined();
  });
  it("keeps Assistants, the select and Make default drawn on a phone", () => {
    for (const part of ["[data-testid=\"presets-open\"]", ".preset-select", "[data-testid=\"preset-make-default\"]"]) {
      const selector = `.preset-picker:not(.model-picker):not(.chat-project).preset-picker > ${part}`;
      expect(value("presets/presets.css", PHONE, selector, "display"), selector).not.toBe("none");
    }
  });
  it("the assistant select takes its own full-width row on a phone, 44 px high, with no ellipsis", () => {
    const sel = ".preset-picker:not(.model-picker):not(.chat-project) > .preset-select[data-testid=\"preset-picker\"]";
    expect(value("presets/presets.css", PHONE, sel, "flex")).toBe("1 1 100%");
    expect(value("presets/presets.css", PHONE, sel, "max-width")).toBe("100%");
    expect(value("presets/presets.css", PHONE, sel, "text-overflow")).toBeUndefined();
    expect(value("presets/presets.css", PHONE, sel, "min-height")).toBe("44px");
  });
  it("its label stays visible on a phone", () => {
    const label = ".preset-picker:not(.model-picker):not(.chat-project) > .preset-label";
    expect(value("presets/presets.css", PHONE, label, "position")).toBeUndefined();
    expect(value("presets/presets.css", PHONE, label, "width")).toBeUndefined();
  });
  it("Make default is a 44 px target on a phone", () => {
    const make = ".preset-picker:not(.model-picker):not(.chat-project) > [data-testid=\"preset-make-default\"]";
    expect(value("presets/presets.css", PHONE, make, "min-height")).toBe("44px");
  });
  it("New runs use … wraps whole on a phone", () => {
    expect(value("presets/presets.css", PHONE, ".preset-new-runs", "text-overflow")).toBe("clip");
    expect(value("presets/presets.css", PHONE, ".preset-new-runs", "white-space")).toBe("normal");
  });
});

describe("the Chat | Graph toggle", () => {
  it("keeps its full width when the header wraps", () => {
    expect(value("chat/chat.css", undefined, ".mode-toggle", "flex")).toBe("none");
    expect(value("chat/chat.css", undefined, ".mode-toggle", "min-width")).toBe("max-content");
    expect(value("chat/chat.css", undefined, ".mode-segment", "white-space")).toBe("nowrap");
  });
});
