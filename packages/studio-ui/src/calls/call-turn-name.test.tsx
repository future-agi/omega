// A model call opened names its place in the step it belongs to, not a "Turn": the runtime's turn counts the step's own
// model calls (0 is its first), so on the second turn of a conversation the card said "Turn 1" under a header that
// says "Turn 2 of 3" (grade C, S4-call-from-thread-390). A "Turn" on the page is the conversation's turn, only.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioModelCall } from "@omega/studio-protocol/client";
import { ModelDetails } from "./CallsTab.js";

const call = (turn: number): StudioModelCall => ({
  callId: `m${turn}`, model: "echo", turn, startedAt: null, durationMs: 40, usage: null, costUsd: null, toolCalls: [], content: null
});

describe("a model call's place", () => {
  it("is not called a turn", () => {
    const html = renderToStaticMarkup(<ModelDetails call={call(0)} />);
    expect(html).not.toContain("<dt>Turn</dt>");
  });

  it("says which model call of the step it was", () => {
    expect(renderToStaticMarkup(<ModelDetails call={call(0)} />)).toContain("<dt>In this step</dt><dd>Model call 1</dd>");
    expect(renderToStaticMarkup(<ModelDetails call={call(2)} />)).toContain("<dt>In this step</dt><dd>Model call 3</dd>");
  });
});
