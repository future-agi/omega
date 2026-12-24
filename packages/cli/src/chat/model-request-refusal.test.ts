import { describe, expect, it } from "vitest";
import { knownTurnFailureHeadline } from "./turn-failure-headlines.js";
import { modelRequestRefusal } from "./model-request-refusal.js";
import { buildOneShotTurnFailure, formatOneShotTurnFailure } from "./one-shot-turn-failure.js";
import { formatTuiTurnError } from "./tui/turn-error-copy.js";

const failed = (text: string) =>
  `Model provider openrouter/free failed: 404 ${JSON.stringify({ error: { message: text, code: 404 }, user_id: "user_private" })}`;
const POLICY =
  "No endpoints found matching your data policy (Free model training). Configure: https://example.test/provider-link";
const GUARDRAIL =
  "No endpoints available matching your guardrail restrictions and data policy. Configure: https://example.test/provider-link";
const TOOLS =
  "No endpoints found that support tool use. To learn more about provider routing, visit: https://example.test/provider-link";
const PARAMETERS = "No endpoints found that can handle the requested parameters. Provider-Words";
const UNKNOWN = "No endpoints found for openrouter/nosuch.";

const oneShot = (text: string) =>
  buildOneShotTurnFailure({
    message: failed(text),
    backend: "openrouter",
    model: "openrouter/free",
  });

describe("a 404 for a model that exists", () => {
  it.each([POLICY, GUARDRAIL])("%s: the privacy settings and where to change them", (text) => {
    expect(modelRequestRefusal(failed(text))).toBe("privacy");
    const shown = formatOneShotTurnFailure(oneShot(text));
    expect(shown).toContain("the privacy settings of your OpenRouter account block this model");
    expect(shown).toContain("https://openrouter.ai/settings/privacy");
    const chat = formatTuiTurnError(new Error(failed(text)));
    expect(chat).toContain("https://openrouter.ai/settings/privacy");
    expect(knownTurnFailureHeadline(chat.split("\n")[0]!)).toBeDefined();
    for (const out of [shown, chat]) {
      expect(out).not.toMatch(/has no model named|example\.test|No endpoints|user_private/u);
    }
  });

  it.each([TOOLS, PARAMETERS])("%s: this model cannot take the request", (text) => {
    expect(modelRequestRefusal(failed(text))).toBe("request");
    const failure = oneShot(text);
    expect(failure.next).toEqual(["omega models"]);
    const chat = formatTuiTurnError(new Error(failed(text)));
    expect(chat).toContain("this model cannot take the request");
    expect(chat).toContain("/model");
    expect(knownTurnFailureHeadline(chat.split("\n")[0]!)).toBeDefined();
    for (const out of [formatOneShotTurnFailure(failure), chat]) {
      expect(out).toContain("cannot take the request");
      expect(out).not.toMatch(
        /has no model named|example\.test|No endpoints|Provider-Words|privacy/u,
      );
    }
  });

  it("a model that does not exist keeps its advice", () => {
    for (const text of [
      UNKNOWN,
      "openrouter/nosuch is not a valid model ID",
      "No endpoints found for acme/guardrail-7b.",
    ]) {
      expect(modelRequestRefusal(failed(text))).toBeUndefined();
      expect(oneShot(text).fix).toBe(
        'openrouter has no model named "openrouter/free". `omega models` lists the model ids this install knows; run this command again with one of them.',
      );
      expect(oneShot(text).cause.detail).toBe(`404 ${text}`);
    }
    const shown = formatTuiTurnError(new Error(failed(UNKNOWN)));
    expect(shown).toContain("Message failed.\nUse /model to choose another model.\n");
    expect(shown).toContain("\nDetails withheld.");
    // What a reply only quotes decides nothing.
    expect(
      modelRequestRefusal(`404 {"error":{"message":"bad","input":"${POLICY}"}}`),
    ).toBeUndefined();
  });
});
