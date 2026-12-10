import { describe, expect, it } from "vitest";
import { parseStudioChatSendRequest } from "./chat.js";

describe("a chat message's tracing project", () => {
  it("keeps the project a message names and leaves it out when none is named", () => {
    expect(parseStudioChatSendRequest({ message: "Hi", project: "Support triage" })).toEqual({ message: "Hi", project: "Support triage" });
    expect("project" in parseStudioChatSendRequest({ message: "Hi" })).toBe(false);
  });
  it("refuses an empty or non-text project", () => {
    for (const project of ["", 7, null, "x".repeat(129)]) expect(() => parseStudioChatSendRequest({ message: "Hi", project })).toThrow(/project/);
  });
});
