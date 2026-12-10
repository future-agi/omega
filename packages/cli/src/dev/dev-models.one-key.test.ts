// The models line of omega dev and the one key. A model is ready
// through the one key only when the gateway lists its exact catalogue id, and the CLI reads no catalogue,
// so the line makes no one-key claim: with a gateway key set under Core's names (AGENTCC_API_KEY, AGENTCC_BASE_URL),
// or under the retired FUTUREAGI_* names (no alias), every model reads exactly as with none. A vendor's own key
// keeps its plain label (BYOK), and only names are ever printed.

import { describe, expect, it } from "vitest";
import { credentialNames, modelsLine, projectModels } from "./dev-models.js";

/** Made-up values, built at run time so no credential-shaped literal sits in this file. */
const VALUE = ["sk", "agentcc", "cli-key-not-real-0001"].join("-");
const OWN = ["sk", "own-openai-key-not-real"].join("-");
const SPECS = ["openai:gpt-5-mini", "vertex:gemini-3.5-flash", "claude:claude-sonnet-4-6", "futureagi:openai/gpt-4o-mini", "ollama:llama3", "acme:big"];
const ONE_KEY_SETS: ReadonlyArray<Readonly<Record<string, string>>> = [
  { AGENTCC_API_KEY: VALUE },
  { AGENTCC_API_KEY: VALUE, AGENTCC_BASE_URL: "http://127.0.0.1:9/v1" },
  { FUTUREAGI_API_KEY: VALUE },
  { FUTUREAGI_API_KEY: VALUE, FUTUREAGI_GATEWAY_URL: "http://127.0.0.1:9/v1" }
];

describe("omega dev's models line and the one key (no catalogue here, so no claim)", () => {
  it("reads every model exactly as with no one-key variable, whichever names are set", () => {
    const none = projectModels(SPECS, credentialNames({ PATH: "/bin" }));
    for (const set of ONE_KEY_SETS) {
      const label = Object.keys(set).join(",");
      const models = projectModels(SPECS, credentialNames({ PATH: "/bin", ...set }));
      expect(models, label).toEqual(none);
      for (const asks of [true, false]) expect(modelsLine(models, asks), label).toBe(modelsLine(none, asks));
      expect(modelsLine(models, false), label).not.toContain(VALUE);
      // A name the project's manifest env declares counts the same way (the worker applies that env): still no claim.
      expect(projectModels(["openai:gpt-5-mini"], credentialNames({}, Object.keys(set)))[0], label).toMatchObject({ ready: false });
    }
    expect(modelsLine(projectModels(["openai:gpt-5-mini"], credentialNames({ PATH: "/bin", ...ONE_KEY_SETS[1] })), false))
      .toBe("Models: none found for gpt-5-mini (OpenAI); set OPENAI_API_KEY to run the agents that use it");
  });

  it("keeps a vendor's own key as what makes its models ready (BYOK); a futureagi: spec reads as a vendor it does not know", () => {
    for (const set of ONE_KEY_SETS) {
      const label = Object.keys(set).join(",");
      const both = projectModels(["openai:gpt-5-mini", "google:gemini-3.5-flash"], credentialNames({ OPENAI_API_KEY: OWN, ...set }));
      expect(modelsLine(both, false), label).toBe("Models: gpt-5-mini (OpenAI); none found for gemini-3.5-flash (Google), set GOOGLE_API_KEY to run the agents that use it");
      expect(projectModels(["futureagi:openai/gpt-4o-mini"], credentialNames(set))[0], label)
        .toEqual({ spec: "futureagi:openai/gpt-4o-mini", model: "openai/gpt-4o-mini", vendor: "futureagi", ready: null, variables: [] });
    }
  });
});
