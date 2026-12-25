import { describe, expect, it } from "vitest";
import { suggestedOllamaModel } from "./ollama-model-suggestion.js";

/** What an operating system reports for a computer sold with this many GB: a little less than the full amount. */
const reported = (gb: number): number => gb * 1024 ** 3 * 0.96;

describe("suggestedOllamaModel", () => {
  it("names the largest model that leaves the computer room, with its download size", () => {
    const local = "http://localhost:11434";
    expect(
      [4, 8, 12, 16, 24, 32, 128].map((gb) => suggestedOllamaModel(local, reported(gb)).model),
    ).toEqual([
      "qwen3:0.6b",
      "qwen3:1.7b",
      "qwen3:4b",
      "qwen3:8b",
      "qwen3:14b",
      "qwen3:14b",
      "qwen3:14b",
    ]);
    expect(suggestedOllamaModel(local, reported(16)).note).toBe(
      "5.2 GB to download, fits the memory of this computer",
    );
  });

  it("says nothing about memory for an Ollama on another computer", () => {
    expect(suggestedOllamaModel("http://box.lan:11434", reported(128))).toEqual({
      model: "qwen3:4b",
      note: "2.5 GB to download",
    });
    for (const origin of ["http://127.0.0.1:11434", "http://[::1]:11434", "http://0.0.0.0:11434"]) {
      expect(suggestedOllamaModel(origin, reported(8)).model).toBe("qwen3:1.7b");
    }
  });
});
