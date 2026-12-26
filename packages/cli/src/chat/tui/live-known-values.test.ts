import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHeldSecretValues } from "../../connect/known-secret-values.js";
import { registerCredentialVariables } from "../../connect/stored-secret-values.js";
import { maskExternalText, maskKnownValues } from "../../environment-variable-name.js";
import {
  createStreamTerminalSanitizer,
  createThinkingText,
  safeTuiErrorDetail,
  safeTuiHandlers,
  safeTuiText,
} from "./error-safety.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

const LATER = "Fixture2Value8Saved4While6Open";
const EARLIER = "Fixture6Value3Saved9Before1Turn";

beforeEach(() => {
  vi.stubEnv("FIXTURE_DB_PASSWORD", "fixture-development-db");
  vi.stubEnv("FIXTURE_API_KEY", "Fixture5Env7Value3Here");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("known values in live text", () => {
  it("hides a value that was saved while the answer arrives", () => {
    const stream = createStreamTerminalSanitizer();
    let shown = stream.push("The answer begins. ");
    registerHeldSecretValues([LATER]);
    shown += stream.push(`It says ${LATER.slice(0, 14)}`);
    shown += stream.push(`${LATER.slice(14)} and ends.`) + stream.flush();
    expect(shown).toBe("The answer begins. It says [redacted] and ends.");
  });

  it("hides known values in the thinking that stays with a message", () => {
    registerHeldSecretValues([EARLIER]);
    const messages: TuiMessage[] = [];
    const handlers = safeTuiHandlers({
      onMessage: (message: TuiMessage) => {
        messages.push(message);
      },
    } as unknown as TuiEventHandlers);
    handlers.onMessage({
      id: "a",
      role: "assistant",
      text: "Done.",
      reasoning: `First I use ${EARLIER}.`,
    });
    expect(messages[0]?.reasoning).toBe("First I use [redacted].");

    const thinking = createThinkingText();
    for (const piece of ["First I use ", EARLIER.slice(0, 12), EARLIER.slice(12)])
      thinking.add(piece);
    thinking.settle();
    expect(thinking.shown()).toBe("First I use [redacted]");
  });

  it("adds the end of the thinking text that waited when the model's reply is complete", () => {
    registerHeldSecretValues([EARLIER]);
    const thinking = createThinkingText();
    expect(thinking.add(`I look at ${EARLIER.slice(0, 5)}`).text).toBe("I look at ");
    thinking.settle();
    expect(thinking.shown()).toBe(`I look at ${EARLIER.slice(0, 5)}`);
    expect(thinking.add(" next").text).toBe(`I look at ${EARLIER.slice(0, 5)} next`);
  });

  it.each(["Fix1Val2Sav3", "Fix4Val5Save6a", "Fix7Val8Saved9b"])(
    "hides the saved value %s in the answer, the message and the thinking",
    (saved) => {
      registerHeldSecretValues([saved]);
      const stream = createStreamTerminalSanitizer();
      let shown = "";
      for (const piece of ["It is ", saved.slice(0, 6), `${saved.slice(6)} now`])
        shown += stream.push(piece);
      expect(shown + stream.flush()).toBe("It is [redacted] now");
      const messages: TuiMessage[] = [];
      const handlers = safeTuiHandlers({
        onMessage: (message: TuiMessage) => {
          messages.push(message);
        },
      } as unknown as TuiEventHandlers);
      handlers.onMessage({
        id: "a",
        role: "assistant",
        text: `It is ${saved} now`,
        reasoning: `I use ${saved} here`,
      });
      expect(messages[0]).toMatchObject({
        text: "It is [redacted] now",
        reasoning: "I use [redacted] here",
      });
      const thinking = createThinkingText();
      for (const piece of ["I use ", saved.slice(0, 6), `${saved.slice(6)} here`])
        thinking.add(piece);
      thinking.settle();
      expect(thinking.shown()).toBe("I use [redacted] here");
    },
  );

  it("keeps the length rule of a printed answer", () => {
    registerHeldSecretValues(["Fix4Val5Save6a"]);
    expect(maskKnownValues("It is Fix4Val5Save6a now", { isAnswer: true })).toBe(
      "It is Fix4Val5Save6a now",
    );
  });

  it("keeps an environment value that reads like ordinary text on the screen, and hides any other", () => {
    const text = "Connect to fixture-development-db with Fixture5Env7Value3Here";
    const shown = "Connect to fixture-development-db with [redacted]";
    expect(safeTuiText(text)).toBe(shown);
    expect(safeTuiErrorDetail(new Error(text))).toBe(`Error: ${shown}`);
    const stream = createStreamTerminalSanitizer();
    expect(stream.push(text) + stream.flush()).toBe(shown);
    expect(maskExternalText(text)).toBe("Connect to [redacted] with [redacted]"); // text for a file or a log
  });

  it("hides the short value of a variable that a provider's definition names", () => {
    vi.stubEnv("FIXTURE_LOGIN", "fx7short9");
    registerCredentialVariables(["FIXTURE_LOGIN"]);
    expect(safeTuiErrorDetail(new Error("rejected fx7short9 today"))).toBe(
      "Error: rejected [redacted] today",
    );
  });
});
