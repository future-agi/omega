// Add a model: a model that goes through the one-key gateway says so, plainly, and only that one.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { AddModelSheet } from "./AddModelSheet.js";
import type { StudioModelNeed } from "./model-access.js";

const need = (leg: string | undefined): StudioModelNeed => ({
  entryId: "support", model: "openai:gpt-5-mini", ready: false, provider: { id: "openai", name: "OpenAI", keyLabel: "OpenAI API key" },
  alternatives: [], setupCommand: "export OPENAI_API_KEY=<your OpenAI API key>",
  models: [{ model: "openai:gpt-5-mini", provider: "openai", ready: false, ...(leg === undefined ? {} : { leg }) }]
} as unknown as StudioModelNeed);

const words = (leg: string | undefined): string => {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  const html = renderToStaticMarkup(<ConnectionProvider connection={connection}><AddModelSheet agent="Support" need={need(leg)} done={() => undefined} /></ConnectionProvider>);
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
};

describe("Add model's credits note", () => {
  it("Add model shows Uses Future AGI credits only for a gateway model", () => {
    expect(words("gateway")).toContain("Uses Future AGI credits.");
    for (const leg of ["vendor", "native", undefined]) expect(words(leg)).not.toContain("Uses Future AGI credits");
  });
});
