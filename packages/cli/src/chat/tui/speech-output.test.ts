import { describe, expect, it } from "vitest";
import type { OmegaSpeechProvider } from "@omega/core";
import {
  createTuiSpeechOutput,
  speechFailureLine,
  spokenTextForReply,
  tuiSpeechOutputEnabled,
} from "./speech-output.js";

function testProvider(onSynthesize: (text: string) => void): OmegaSpeechProvider {
  return {
    id: "test-speech",
    supports: ["audio", "text"],
    async transcribe() {
      return { text: "" };
    },
    async synthesize({ text }) {
      onSynthesize(text);
      return { audio: new Uint8Array([1, 2, 3]), format: "mp3", contentType: "audio/mpeg" };
    },
  };
}

describe("TUI speech output", () => {
  it("is opt-in and supports the chat flag or environment setting", () => {
    expect(tuiSpeechOutputEnabled([], {})).toBe(false);
    expect(tuiSpeechOutputEnabled(["--speech-output"], {})).toBe(true);
    expect(tuiSpeechOutputEnabled([], { OMEGA_SPEECH_OUTPUT: "1" })).toBe(true);
    expect(tuiSpeechOutputEnabled([], { OMEGA_SPEECH_OUTPUT: "true" })).toBe(true);
    expect(
      tuiSpeechOutputEnabled(["--speech-output", "--no-speech-output"], {
        OMEGA_SPEECH_OUTPUT: "1",
      }),
    ).toBe(false);
  });

  it("turns a markdown reply into a bounded spoken sentence", () => {
    expect(
      spokenTextForReply(
        "  **Done.** See [the diff](https://example.test). ```ts\nsecret code\n```  ",
      ),
    ).toBe("Done. See the diff. code omitted");
    expect(spokenTextForReply("abcdefghij", 5)).toBe("abcd…");
  });

  it("says why it is silent when OpenAI has ended the voice, and only then", async () => {
    const speak = async (baseUrl: string, status: number): Promise<string> => {
      const output = createTuiSpeechOutput({
        env: { OMEGA_SPEECH_OUTPUT: "1", OMEGA_SPEECH_BASE_URL: baseUrl, OMEGA_SPEECH_API_KEY: "test" },
        fetch: async () => new Response("model not found", { status }),
        playAudio: async () => undefined,
      });
      return await output.speak("Hello.").then(() => "spoken", speechFailureLine);
    };
    const ended = await speak("https://api.openai.com/v1", 404);
    expect(ended).toContain("OpenAI ends its voice model gpt-4o-mini-tts on 6 January 2027.");
    expect(ended).toContain("OMEGA_SPEECH_BASE_URL");
    const other = "speech output failed; the text reply is still available.";
    expect(await speak("https://api.openai.com/v1", 500)).toBe(other);
    expect(await speak("https://speech.example.test/v1", 404)).toBe(other);
    expect(speechFailureLine("no audio player")).toBe(other);
  });

  it("synthesizes and plays the final reply through the configured provider", async () => {
    const spoken: string[] = [];
    const played: Array<{ readonly audio: Uint8Array; readonly contentType: string }> = [];
    const output = createTuiSpeechOutput({
      args: ["--speech-output"],
      provider: testProvider((text) => spoken.push(text)),
      playAudio: async (audio, contentType) => {
        played.push({ audio, contentType });
      },
    });

    await output.speak("The change is ready.");

    expect(output).toMatchObject({ enabled: true, configured: true });
    expect(spoken).toEqual(["The change is ready."]);
    expect(played).toEqual([{ audio: new Uint8Array([1, 2, 3]), contentType: "audio/mpeg" }]);
  });

  it("does not invoke a provider when speech is disabled", async () => {
    let calls = 0;
    const output = createTuiSpeechOutput({
      provider: testProvider(() => {
        calls += 1;
      }),
      playAudio: async () => undefined,
    });

    await output.speak("Keep this text-only.");

    expect(output).toMatchObject({ enabled: false, configured: false });
    expect(calls).toBe(0);
  });
});
