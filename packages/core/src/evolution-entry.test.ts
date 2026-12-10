import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as evolution from "./evolution.js";

describe("@omega/core/evolution", () => {
  it("exports chat and voice evolution from one public entry point", () => {
    for (const name of [
      "evolveChatPopulation",
      "createChatFitness",
      "genomeToAgent",
      "createLiveChatCandidateRunner",
      "createLlmChatJudge",
      "recallChatElitesFromMind",
      "evolveVoicePopulation",
      "createVoiceFitness",
      "recallVoiceElitesFromMind"
    ]) {
      expect(typeof (evolution as Record<string, unknown>)[name], name).toBe("function");
    }
  });

  it("is declared as a package subpath", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      exports: Record<string, { types: string; import: string }>;
    };
    expect(pkg.exports["./evolution"]).toEqual({ types: "./dist/evolution.d.ts", import: "./dist/evolution.js" });
  });
});
