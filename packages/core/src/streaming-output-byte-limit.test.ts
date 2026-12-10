import { describe, expect, it } from "vitest";
import { collectModelStream } from "./streaming.js";
import type { ModelStreamEvent } from "./types.js";

const deltas = (...texts: string[]): ModelStreamEvent[] => texts.map((content) => ({ kind: "model.stream.delta", content }));

describe("collectModelStream outputByteLimit", () => {
  it("keeps everything when unset", async () => {
    const out = await collectModelStream(deltas("hello ", "world"));
    expect(out.content).toBe("hello world");
  });

  it("stops appending text past the limit, on a code point boundary", async () => {
    const out = await collectModelStream(deltas("abc", "é€", "tail"), { outputByteLimit: 6 });
    expect(out.content).toBe("abcé");
  });

  it("still forwards every event whole to onEvent", async () => {
    const seen: unknown[] = [];
    await collectModelStream(deltas("abcdef", "ghi"), { outputByteLimit: 2, onEvent: (e) => { seen.push(e.content); } });
    expect(seen).toEqual(["abcdef", "ghi"]);
  });

  it("starts over after a retraction", async () => {
    const events: ModelStreamEvent[] = [...deltas("aaaa"), { kind: "model.stream.retracted" }, ...deltas("bbbb")];
    const out = await collectModelStream(events, { outputByteLimit: 3 });
    expect(out.content).toBe("bbb");
  });
});
