import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunLineView } from "./RunLineView.js";
import type { RunLine } from "./run-line.js";

const line = { status: "succeeded", word: "Done", parts: ["2.1 s"], costHint: undefined } as unknown as RunLine;
const render = (model: unknown) => renderToStaticMarkup(<RunLineView {...({ line, selected: false, model } as unknown as Parameters<typeof RunLineView>[0])} />);

describe("the run line's model", () => {
  it("says no raw model id under the answer: the assistant it ran with names the choice", () => {
    for (const model of [{ effective: "local:alt", source: "thread" }, { effective: "local:base", source: "agent" }, undefined]) {
      const html = render(model);
      expect(html).not.toContain("run-model");
      expect(html).not.toContain("model:");
    }
  });
});
