// The question typed on Home's card goes with the person into the agent's conversation: carried once, for that agent.

import { describe, expect, it } from "vitest";
import { carryText, takeCarried } from "./carried-text.js";

describe("text carried from Home into a conversation", () => {
  it("is given once, to the agent it was typed for", () => {
    carryText("support", "Where is order A-1042?");
    expect(takeCarried("checkout")).toBeUndefined();
    expect(takeCarried("support")).toEqual({ text: "Where is order A-1042?", input: "Where is order A-1042?" });
    expect(takeCarried("support")).toBeUndefined();
  });
  it("carries nothing for blank text", () => {
    carryText("support", "   ");
    expect(takeCarried("support")).toBeUndefined();
  });
});
