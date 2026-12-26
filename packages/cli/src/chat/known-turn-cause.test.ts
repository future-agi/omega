import { describe, expect, it } from "vitest";
import { knownChatTurnCause, knownTurnCause } from "./known-turn-cause.js";
import { buildOneShotTurnFailure } from "./one-shot-turn-failure.js";
import { formatTuiTurnError } from "./tui/turn-error-copy.js";
import { renderFailedTurnOutput } from "./turn-output.js";

const cause = (message: string, provider = "openai", untrustedCertificate = false) =>
  knownTurnCause({
    message,
    asked: { model: "example-one", provider, env: {} },
    untrustedCertificate,
  });

/** What a script gets from a failed message: stdout and stderr apart. */
function failed(
  message: string,
  options: { oneShot?: boolean; tls?: boolean; json?: boolean } = {},
) {
  let out = "";
  let err = "";
  renderFailedTurnOutput({
    io: {
      stdout: { write: (text: string) => ((out += text), true) },
      stderr: { write: (text: string) => ((err += text), true) },
    },
    json: options.json === true,
    turn: 1,
    line: "hi",
    message,
    ...(options.tls === true ? { untrustedCertificate: true } : {}),
    asked: { model: "example-one", provider: "perplexity", env: {} },
    ...(options.oneShot === true
      ? { oneShot: { backend: "perplexity", model: "example-one" } }
      : {}),
  });
  return { out, err };
}

const EFFORT = "400 reasoning_effort is not enabled for this model";
const TOOLS = "400 Tool calling is not supported for this model: example-one";

describe("the cause of a failed message", () => {
  it.each([
    "400 Unsupported parameter: 'reasoning.effort' is not supported with this model.",
    EFFORT,
    "400 Model example-4 does not support parameter reasoningEffort.",
    "400 This model does not support the effort parameter.",
  ])("names an effort the model does not take: %s", (message) => {
    expect(cause(message)?.inChat).toContain("/effort auto");
    expect(cause(message)?.again).toContain("without --effort");
  });

  it("names a model without tools, and a server that has them turned off", () => {
    expect(cause(TOOLS)?.what).toBe("This model can't use tools, and Omega works with them.");
    expect(cause("400 x does not support tools", "ollama")?.again).toContain(
      "ollama pull qwen3:4b",
    );
    expect(cause('400 "auto" tool choice requires --enable-auto-tool-choice')?.what).toContain(
      "turned off",
    );
  });

  it("says of three replies cut in a row what helps, in every form of the chat", () => {
    // As the core words it: OmegaOutputLimitRepeatedError in runtime-not-run-tool-turn.ts.
    const message =
      "The run stopped: the model's reply reached its output limit 3 times in a row in the middle of a tool call. " +
      "Ask for smaller parts, raise the output limit (maxOutputTokens), or choose another model.";
    const what = "hree replies in a row were cut off before they were complete.";
    const helps = ["smaller parts", "--max-output-tokens", "kept"];
    const once = failed(message, { oneShot: true });
    expect(once.err).toContain(what);
    for (const text of [formatTuiTurnError(new Error(message)), failed(message).err, once.err])
      for (const part of [what, ...helps]) expect(text).toContain(part);
    expect(formatTuiTurnError(new Error(message))).toContain("/model");
    expect(once.err).toContain("--model");
    expect(once.err).not.toContain("/model");
  });

  it("says of ten cut replies that no step between them got anything done", () => {
    const message =
      "The run stopped: the model's reply reached its output limit 10 times in the middle of a tool call. " +
      "Ask for smaller parts, raise the output limit (maxOutputTokens), or choose another model.";
    const once = failed(message, { oneShot: true });
    for (const text of [formatTuiTurnError(new Error(message)), failed(message).err, once.err]) {
      expect(text).toContain(
        "en replies were cut off before they were complete, and no step between",
      );
      expect(text).toContain("smaller parts");
      expect(text).not.toContain("in a row");
    }
  });

  it("names a model that takes no such files, and leaves what a script reads as it was", () => {
    const refused = (kinds: string) =>
      `Model provider groq does not support required modalities: ${kinds}.`;
    for (const [kinds, what, next] of [
      ["image", "no pictures", "without --image"],
      ["image (Ollama lists no vision capability for x)", "no pictures", "without --image"],
      ["file", "no PDF or other files", "Omega reads the text of a PDF"],
      ["image, file", "no PDF or other files", "Omega reads the text of a PDF"],
    ] as const) {
      expect(cause(refused(kinds))?.what, kinds).toBe(
        `This model takes ${what}, so the message was not sent.`,
      );
      expect(cause(refused(kinds))?.again, kinds).toContain(next);
    }
    expect(cause(refused("event"))).toBeUndefined();
    const once = failed(refused("image"), { oneShot: true });
    expect(once.err).toContain("with a model that takes pictures, or without --image");
    expect(once.out).toBe(
      failed(refused("event"), { oneShot: true }).out.replace(
        "modalities: event",
        "modalities: image",
      ),
    );
    const record = (kinds: string) =>
      JSON.parse(failed(refused(kinds), { oneShot: true, json: true }).out).recovery;
    expect(record("image").fix).toBe(record("event").fix);
  });

  it("names a certificate that is not trusted here", () => {
    expect(cause("fetch failed", "mine", true)?.inChat).toContain("NODE_EXTRA_CA_CERTS");
  });

  it("names nothing it does not know, also when the refused text only quotes such words", () => {
    expect(cause("400 something else")).toBeUndefined();
    expect(cause("fetch failed")).toBeUndefined();
    expect(
      cause(
        '400 {"error":{"message":"Bad request","failed_generation":"reasoning_effort is not supported"}}',
      ),
    ).toBeUndefined();
  });

  it("names a rate limit in a chat, and leaves a server that is not reached to /retry", () => {
    const chat = (message: string) =>
      knownChatTurnCause({ message, asked: undefined, untrustedCertificate: false });
    expect(chat("429 Too many requests")?.what).toMatch(/^[A-Z]/u);
    expect(chat("fetch failed: ECONNREFUSED")).toBeUndefined();
    expect(chat("400 something else")).toBeUndefined();
  });

  it("says it on stderr, and leaves what a script reads on stdout as it was", () => {
    const chat = failed(EFFORT);
    expect(chat.err).toContain("doesn't take the reasoning effort");
    expect(chat.out).toBe(failed("400 something else").out);
    const once = failed(EFFORT, { oneShot: true });
    expect(once.err).toContain("Fix: Run this command again without --effort");
    expect(once.out).not.toContain("--effort");
    const tls = failed("fetch failed", { oneShot: true, tls: true });
    expect(tls.err).toContain("NODE_EXTRA_CA_CERTS");
    expect(tls.out).toBe(failed("fetch failed", { oneShot: true }).out);
  });

  it("keeps the fix in the record of a one-shot as it was", () => {
    const fix = (message: string) =>
      buildOneShotTurnFailure({ message, backend: "perplexity", model: "example-one" }).fix;
    expect(fix(TOOLS)).toBe(fix("400 something else"));
    expect(fix("400 example-one does not support tools")).toContain("this model has none");
    expect(JSON.parse(failed(EFFORT, { oneShot: true, json: true }).out).recovery.fix).toBe(
      fix("400 something else"),
    );
  });
});
