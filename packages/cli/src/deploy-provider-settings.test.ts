// What omega deploy says about a provider's key that a deployment gets without the address set for it here.
import { describe, expect, it } from "vitest";
import { settingsLeftInShell } from "./deploy-provider-settings.js";

const shell = {
  OPENAI_API_KEY: "synthetic",
  OPENAI_BASE_URL: "https://gateway.example/v1",
  OPENAI_ORG_ID: "org-synthetic",
};

describe("settingsLeftInShell", () => {
  it("names what is set here and not given, and where the key goes without it", () => {
    const line = settingsLeftInShell(["OPENAI_API_KEY", "MODE"], shell);
    expect(line).toEqual([
      "set here, not given to the deployment: OPENAI_BASE_URL, OPENAI_ORG_ID (without OPENAI_BASE_URL, OPENAI_API_KEY goes to api.openai.com). To give one: --env NAME=value, or --secret NAME",
    ]);
    expect(line.join("")).not.toMatch(/synthetic|gateway/u);
    expect(settingsLeftInShell(["OPENAI_API_KEY", "OPENAI_BASE_URL"], shell)).toEqual([
      "set here, not given to the deployment: OPENAI_ORG_ID. To give one: --env NAME=value, or --secret NAME",
    ]);
  });

  it("says nothing without a key, with everything given, and with nothing set beside the key", () => {
    expect(settingsLeftInShell([], shell)).toEqual([]);
    expect(settingsLeftInShell(["MODE"], shell)).toEqual([]);
    expect(settingsLeftInShell(Object.keys(shell), shell)).toEqual([]);
    expect(settingsLeftInShell(["OPENAI_API_KEY"], { OPENAI_API_KEY: "synthetic" })).toEqual([]);
  });
});
