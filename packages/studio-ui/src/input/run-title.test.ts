// A conversation started by a run whose input has no words of its own is titled "Run of <agent> at <time>", never "Conversation N".

import { describe, expect, it } from "vitest";
import { conversationName, nameWords, runTitle } from "./composer-shape.js";

describe("the title of a conversation started by a JSON input", () => {
  const at = new Date(2026, 10, 22, 14, 5);
  it("is the input's first meaningful value when it has one", () => {
    expect(runTitle({ order_id: "A-1001", amount: 129 }, "Refunds", at)).toBe(conversationName(nameWords({ order_id: "A-1001", amount: 129 })));
  });
  it("is Run of <agent> at <time> when the input holds nothing to read", () => {
    for (const input of [{}, { note: null }, { note: "  " }, [], null]) expect(runTitle(input, "Refunds", at), JSON.stringify(input)).toBe("Run of Refunds at 14:05");
  });
});
