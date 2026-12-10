// A phone has no keyboard: the keyboard hints (the composer's earlier-input keys, the review screen's key list) are hidden at 600 px and
// below and on a coarse pointer, and a long page title wraps with its full text as the title attribute. The stylesheets are read as
// written (jsdom draws no layout) and the page's title is rendered; not browser evidence.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { ProjectScreen } from "./ProjectScreen.js";
import { fixture, fresh, project, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));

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
const allRules = () => ["input/input.css", "annotation-queues/reviewer.css", "home/home.css", "projects/projects.css"].flatMap((file) => {
  try { return rulesOf(file); } catch { return []; }
});
const hides = (selector: string, query: RegExp) => allRules().some((rule) => rule.media !== undefined && query.test(rule.media)
  && rule.selectors.some((item) => item.includes(selector)) && rule.declarations.get("display") === "none");

describe("keyboard hints on a phone", () => {
  it("hides the composer's earlier-input hint at 600 px and below", () => {
    expect(hides(".composer-hint", /max-width:\s*(599|600)px/)).toBe(true);
  });
  it("hides the composer's earlier-input hint on a coarse pointer", () => {
    expect(hides(".composer-hint", /pointer:\s*coarse/)).toBe(true);
  });
  it("hides the review screen's key list at 600 px and below, or on a coarse pointer", () => {
    expect(hides(".reviewer-hint", /max-width:\s*(599|600)px|pointer:\s*coarse/)).toBe(true);
  });
});

describe("a long page title on a phone", () => {
  let host: ActionHost | undefined;
  beforeEach(() => fresh());
  afterEach(() => { host?.unmount(); host = undefined; });

  it("carries its full name as the title attribute of the heading", async () => {
    const name = "Quarterly support triage evaluation for the enterprise billing assistants";
    fixture.projects = [project("proj_1", name)];
    host = new ActionHost(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />);
    await host.settle();
    const heading = /<h1[^>]*data-testid="project-title"[^>]*>/.exec(renderToStaticMarkup(host.tree))?.[0] ?? "";
    expect(heading).toContain(`title="${name}"`);
  });

  it("wraps long words or truncates with an ellipsis instead of being clipped", () => {
    const title = allRules().filter((rule) => rule.selectors.includes(".home-title"));
    const wraps = title.some((rule) => /^(anywhere|break-word)$/.test(rule.declarations.get("overflow-wrap") ?? "") || rule.declarations.get("word-break") === "break-word"
      || rule.declarations.get("text-overflow") === "ellipsis");
    expect(wraps, ".home-title needs overflow-wrap or text-overflow").toBe(true);
  });
});
