// The empty project's "What Studio can't do yet" names only what Studio can't do: the header's Deploy button and the
// rail's "Open a deployment thread…" ship, so neither is listed as missing.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmptyProject, NOT_YET } from "./EmptyProject.js";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
  .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

describe("what Studio can't do yet", () => {
  it("does not list deploying from Studio, which the header's Deploy button does", () => {
    expect(NOT_YET.map(([what]) => what)).not.toContain("Deploying from Studio");
  });
  it("does not list bringing a production conversation here, which Open a deployment thread… does", () => {
    expect(NOT_YET.map(([what]) => what)).not.toContain("Bringing a production conversation here");
  });
  it("shows neither shipped feature on the empty project's first screen", () => {
    const shown = text(renderToStaticMarkup(<EmptyProject project="scratch" />));
    expect(shown).toContain("What Studio can't do yet");
    expect(shown).not.toContain("Deploying from Studio");
    expect(shown).not.toContain("part of the deployments program");
    expect(shown).not.toContain("Bringing a production conversation here");
    expect(shown).not.toContain("until it is proven end to end");
  });
});
