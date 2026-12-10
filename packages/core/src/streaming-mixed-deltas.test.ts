import { describe, expect, it } from "vitest";
import { collectModelStream, streamModelResponse } from "./streaming.js";
import type { ContentPart, ModelProvider, ModelStreamEvent } from "./types.js";

describe("mixed streaming delta order", () => {
  it("collects a custom provider's string/part/string deltas in callback order", async () => {
    const provider: ModelProvider = {
      id: "mixed-delta-fixture",
      supports: ["text"],
      async generate() {
        throw new Error("generate must not run");
      },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.delta", content: "A" };
        yield { kind: "model.stream.delta", content: [{ type: "text", text: "B" }] };
        yield { kind: "model.stream.delta", content: "C" };
        yield { kind: "model.stream.completed", response: { content: "ABC" } };
      }
    };
    const displayed: Array<string | ContentPart[]> = [];
    const response = await collectModelStream(streamModelResponse(provider, {
      agent: {
        id: "mixed-delta-agent",
        name: "Mixed delta agent",
        instructions: "Return the fixture answer.",
        model: provider.id
      },
      messages: [],
      tools: [],
      modalities: ["text"]
    }), {
      onEvent(event) {
        if (event.kind === "model.stream.delta" && event.content !== undefined) {
          displayed.push(event.content);
        }
      }
    });

    expect(displayed).toEqual(["A", [{ type: "text", text: "B" }], "C"]);
    expect(response.content).toEqual([
      { type: "text", text: "A" },
      { type: "text", text: "B" },
      { type: "text", text: "C" }
    ]);
  });

  it("keeps array-first text ahead of later string deltas", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: [{ type: "text", text: "A" }] },
      { kind: "model.stream.delta", content: "B" },
      { kind: "model.stream.completed", response: { content: "ignored completion" } }
    ]);

    expect(response.content).toEqual([
      { type: "text", text: "A" },
      { type: "text", text: "B" }
    ]);
  });

  it("joins consecutive strings at their position across repeated part batches", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: "A" },
      { kind: "model.stream.delta", content: "B" },
      { kind: "model.stream.delta", content: [{ type: "text", text: "C" }] },
      { kind: "model.stream.delta", content: "D" },
      { kind: "model.stream.delta", content: "E" },
      { kind: "model.stream.delta", content: [] },
      { kind: "model.stream.delta", content: [{ type: "text", text: "F" }] },
      { kind: "model.stream.delta", content: "G" },
      { kind: "model.stream.delta", content: "H" }
    ]);

    expect(response.content).toEqual([
      { type: "text", text: "AB" },
      { type: "text", text: "C" },
      { type: "text", text: "DE" },
      { type: "text", text: "F" },
      { type: "text", text: "GH" }
    ]);
  });

  it("keeps media, captions, and event parts in arrival order without changing supplied parts", async () => {
    const image: ContentPart = { type: "image", url: "https://example.invalid/stream-image.png", mimeType: "image/png" };
    const caption: ContentPart = Object.freeze({
      type: "text",
      text: "Image caption.",
      mimeType: "text/plain",
      metadata: { source: "fixture" }
    });
    const marker: ContentPart = { type: "event", name: "fixture-marker", payload: { position: "after-image" } };
    const parts = [image, caption];
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: "Before image." },
      { kind: "model.stream.delta", content: parts },
      { kind: "model.stream.delta", content: "After image." },
      { kind: "model.stream.delta", content: [marker] },
      { kind: "model.stream.delta", content: "After marker." }
    ]);

    expect(response.content).toEqual([
      { type: "text", text: "Before image." },
      image,
      caption,
      { type: "text", text: "After image." },
      marker,
      { type: "text", text: "After marker." }
    ]);
    expect(parts).toEqual([image, caption]);
    expect(caption.text).toBe("Image caption.");
  });

  it("discards all mixed draft content before collecting replacement deltas in order", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: "discard prefix" },
      { kind: "model.stream.delta", content: [{ type: "text", text: "discard part" }] },
      { kind: "model.stream.delta", content: "discard suffix" },
      { kind: "model.stream.retracted" },
      { kind: "model.stream.delta", content: [{ type: "text", text: "A" }] },
      { kind: "model.stream.delta", content: "B" },
      { kind: "model.stream.delta", content: [{ type: "text", text: "C" }] },
      { kind: "model.stream.delta", content: "D" },
      { kind: "model.stream.completed", response: { content: "ABCD" } }
    ]);

    expect(response.content).toEqual([
      { type: "text", text: "A" },
      { type: "text", text: "B" },
      { type: "text", text: "C" },
      { type: "text", text: "D" }
    ]);
  });
});

describe("streaming content compatibility controls", () => {
  it("returns a string for string-only deltas and ignores completed content", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: "A" },
      { kind: "model.stream.delta", content: "" },
      { kind: "model.stream.delta", content: "B" },
      { kind: "model.stream.completed", response: { content: "ignored completion" } }
    ]);

    expect(response.content).toBe("AB");
  });

  it("preserves the joined string prefix when all strings precede parts", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: "A" },
      { kind: "model.stream.delta", content: "B" },
      { kind: "model.stream.delta", content: [{ type: "text", text: "C" }] },
      { kind: "model.stream.delta", content: [{ type: "text", text: "D" }] }
    ]);

    expect(response.content).toEqual([
      { type: "text", text: "AB" },
      { type: "text", text: "C" },
      { type: "text", text: "D" }
    ]);
  });

  it("preserves part-only content, including empty text parts and metadata", async () => {
    const parts: ContentPart[] = [
      { type: "text", text: "", metadata: { source: "fixture" } },
      { type: "image", url: "https://example.invalid/stream-image.png" },
      { type: "text", text: "Caption" }
    ];
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: parts.slice(0, 2) },
      { kind: "model.stream.delta", content: parts.slice(2) }
    ]);

    expect(response.content).toEqual(parts);
  });

  it("keeps empty string deltas authoritative over completed content", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: "" },
      { kind: "model.stream.completed", response: { content: "ignored completion" } }
    ]);

    expect(response.content).toBe("");
  });

  it("does not switch string output to parts for empty array deltas", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: [] },
      { kind: "model.stream.delta", content: "A" },
      { kind: "model.stream.delta", content: [] },
      { kind: "model.stream.delta", content: "B" },
      { kind: "model.stream.delta", content: [] }
    ]);

    expect(response.content).toBe("AB");
  });

  it("retains completed content when the only deltas are empty arrays", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: [] },
      { kind: "model.stream.completed", response: { content: "completed fallback" } }
    ]);

    expect(response.content).toBe("completed fallback");
  });

  it("uses completed content when there are no deltas", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.completed", response: { content: "completed fallback" } }
    ]);

    expect(response.content).toBe("completed fallback");
  });

  it("returns an empty string for an empty stream", async () => {
    expect((await collectModelStream([])).content).toBe("");
  });

  it("restores string-only output after retracting a mixed draft", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: "discard prefix" },
      { kind: "model.stream.delta", content: [{ type: "text", text: "discard part" }] },
      { kind: "model.stream.delta", content: "discard suffix" },
      { kind: "model.stream.retracted" },
      { kind: "model.stream.delta", content: "Fresh " },
      { kind: "model.stream.delta", content: "answer" }
    ]);

    expect(response.content).toBe("Fresh answer");
  });

  it("uses completed fallback after retracting a mixed draft", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: "discard prefix" },
      { kind: "model.stream.delta", content: [{ type: "text", text: "discard part" }] },
      { kind: "model.stream.delta", content: "discard suffix" },
      { kind: "model.stream.completed", response: { content: "discard completion" } },
      { kind: "model.stream.retracted" },
      { kind: "model.stream.completed", response: { content: "replacement completion" } }
    ]);

    expect(response.content).toBe("replacement completion");
  });
});
