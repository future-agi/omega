import { describe, expect, it } from "vitest";
import { askedIsMissing, askedNote, askedPick, startRows, withAskedModels } from "./setup-pick.js";
import type { StartAsked, TuiModelOption } from "./types.js";

const option = (
  vendor: string,
  label: string,
  configured: boolean,
  asked?: TuiModelOption["asked"],
): TuiModelOption => ({
  vendor,
  label,
  defaultModel: `${vendor}-default`,
  configured,
  ...(asked !== undefined ? { asked } : {}),
});
const echo = option("echo", "echo", true);
const named = (name: string, more: Partial<StartAsked> = {}): StartAsked => ({
  name,
  model: true,
  unavailable: false,
  ...more,
});

/** The first row, the second row and the note of the start screen. */
const screen = (options: readonly TuiModelOption[], asked?: StartAsked) => {
  const rows = startRows(options, askedPick(options), asked);
  return [...rows.map((row) => `${row.title}: ${row.desc}`), askedNote(options, asked)] as const;
};

describe("the start screen for a model or provider that was asked for", () => {
  it("offers the provider named, with the model, before one that ranks higher", () => {
    const options = [
      option("anthropic", "Anthropic", true),
      option("openai", "OpenAI", true, { provider: true, model: "gpt-4o" }),
      echo,
    ];
    expect(askedPick(options)?.vendor).toBe("openai");
    const [first, , note] = screen(options);
    expect(first).toBe("quick setup: use OpenAI with gpt-4o and jump straight into chat");
    expect(note).toBeUndefined();
  });

  it("offers a provider that has the model and names the others that have it", () => {
    const has = { provider: false, model: "claude-sonnet-5-5" };
    const options = [
      option("openai", "OpenAI", true),
      option("anthropic", "Anthropic", true, has),
      option("opencode", "OpenCode", true, has),
      option("poe", "Poe", false, has),
    ];
    const [first, , note] = screen(options, named("claude-sonnet-5-5"));
    expect(first).toBe(
      "quick setup: use Anthropic with claude-sonnet-5-5 and jump straight into chat",
    );
    expect(note).toBe("Also ready with claude-sonnet-5-5: OpenCode (option 2).");
  });

  it("says what is missing, and offers no other model as if it were the one asked for", () => {
    const asked = named("openai/gpt-4o");
    const options = [
      option("anthropic", "Anthropic", true),
      option("openai", "OpenAI", false, { provider: true, model: "gpt-4o" }),
    ];
    expect(askedIsMissing(options, asked)).toBe(true);
    const [first, second, note] = screen(options, asked);
    expect(first).toMatch(/^connect a model: /u);
    expect(second).toBe("use another model: take the setup tour and pick one — Anthropic is ready");
    expect(note).toBe("openai/gpt-4o needs OpenAI, and there is no key or sign-in for it here.");
  });

  it("says so when no provider lists the model, or when only a provider was named", () => {
    const options = [option("openai", "OpenAI", true)];
    expect(screen(options, named("no-such-model"))[2]).toBe(
      "No provider here lists no-such-model. If you know which one has it, start again with --backend <provider>.",
    );
    const groq = [...options, option("groq", "Groq", false, { provider: true })];
    expect(screen(groq, named("groq", { model: false }))[2]).toBe(
      "Groq has no key or sign-in here.",
    );
  });

  it("names the model it starts instead of one the provider does not have", () => {
    const asked = named("gpt-9", { unavailable: true });
    const options = [option("openai", "OpenAI", true, { provider: true })];
    expect(askedIsMissing(options, asked)).toBe(false);
    const [first, , note] = screen(options, asked);
    expect(first).toBe("quick setup: use OpenAI with openai-default and jump straight into chat");
    expect(note).toBe("gpt-9 is not available there, so quick setup starts with another model.");
  });

  it("is as before when nothing was asked for", () => {
    const options = [option("anthropic", "Anthropic", true), echo];
    expect(askedPick(options)).toBeUndefined();
    expect(askedIsMissing(options, undefined)).toBe(false);
    expect(askedNote(options, undefined)).toBeUndefined();
    expect(withAskedModels(options)).toEqual(options);
    expect(startRows(options, options[0], undefined)[0]?.desc).toBe(
      "use Anthropic and jump straight into chat",
    );
    expect(startRows([echo], undefined, undefined).map((row) => row.title)).toEqual([
      "connect a model",
      "look around first",
    ]);
  });

  it("the model step lists the model that setup starts", () => {
    const options = [option("openai", "OpenAI", true, { provider: true, model: "gpt-4o" })];
    expect(withAskedModels(options)[0]?.defaultModel).toBe("gpt-4o");
  });
});
