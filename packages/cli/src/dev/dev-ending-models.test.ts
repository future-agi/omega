import { describe, expect, it } from "vitest";
import { endingModelLines } from "./dev-ending-models.js";
import { studioDevHumanLines } from "./dev-human-print.js";

const before = new Date("2026-12-24T12:00:00Z");

describe("a model of the project that OpenAI ends", () => {
  it("is named once with its day and another one to write there", () => {
    const specs = [
      "openai:gpt-4o-mini",
      "openai:gpt-6-luna",
      "openrouter:openai/gpt-4.1",
      "anthropic:claude-opus-5-6",
    ];
    expect(endingModelLines(specs, {}, before)).toEqual([
      "OpenAI ends openai:gpt-4o-mini on 14 January 2027. Write another model in the agents that use it, for example openai:gpt-6-luna.",
      "OpenAI ends openrouter:openai/gpt-4.1 on 14 January 2027. Write another model in the agents that use it, for example openrouter:openai/gpt-6-luna.",
    ]);
    expect(endingModelLines(["openai:gpt-4o"], {}, new Date("2027-01-14T00:00:00Z"))[0]).toMatch(
      /^OpenAI ended openai:gpt-4o on 14 January 2027\./u,
    );
  });

  it("is not named on a server at an address of the person's own", () => {
    const env = { OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    expect(endingModelLines(["openai:gpt-4o-mini"], env, before)).toEqual([]);
    expect(
      endingModelLines(
        ["openai:gpt-4o-mini"],
        { OPENAI_BASE_URL: "https://api.openai.com/v1" },
        before,
      ),
    ).toHaveLength(1);
  });

  it("stands under the models line at the start", () => {
    const lines = studioDevHumanLines({
      url: "http://127.0.0.1:4191",
      pageUrl: "http://127.0.0.1:4191/#key",
      opened: undefined,
      project: { name: "shop", entries: [], source: undefined as never },
      runnable: new Set(),
      models: "Models: gpt-4o-mini (OpenAI)",
      ending: endingModelLines(["openai:gpt-4o-mini"], {}, before),
      storePath: "/p/.omega/studio.sqlite",
      root: "/p",
      keys: false,
    });
    const at = lines.findIndex((line) => line.startsWith("Models: "));
    expect(lines[at + 1]).toContain("OpenAI ends openai:gpt-4o-mini on 14 January 2027");
  });
});
