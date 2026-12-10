// An empty project whose langgraph.json Studio skipped says why and how to fix it, in the project's own words, before the cards.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmptyProject } from "./EmptyProject.js";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

describe("EmptyProject with a skipped langgraph.json", () => {
  it("shows the reason and the fix above the cards", () => {
    const html = renderToStaticMarkup(<EmptyProject project="demo" found={["langgraph.json"]}
      skipped={[{ file: "langgraph.json", reason: "LangGraph execution requires one graph.", fix: "keep one graph per project for now." }]} />);
    expect(html).toContain('data-testid="skipped-config"');
    expect(text(html)).toContain("langgraph.json was not loaded: LangGraph execution requires one graph. Fix: keep one graph per project for now.");
    expect(html.indexOf("skipped-config")).toBeLessThan(html.indexOf("start-cards"));
  });

  it("shows no notice when nothing was skipped", () => {
    expect(renderToStaticMarkup(<EmptyProject project="demo" found={["langgraph.json"]} />)).not.toContain("skipped-config");
  });
});
