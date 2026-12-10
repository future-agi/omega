import { describe, expect, it } from "vitest";
import {
  CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL,
  normalizeBackgroundTaskOrigin,
  parseBackgroundTaskOrigin,
  sanitizeBackgroundTaskOrigin,
  type ChatBackgroundTaskOrigin,
} from "./background-task-origin.js";

const ORIGIN: ChatBackgroundTaskOrigin = {
  protocol: CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL,
  source: "dispatch_task_tree",
  rootTask: "Wire the organism organs into chat.",
  planProtocol: "omega-chat-task-plan/v0",
  dispatchProtocol: "omega-chat-task-dispatch/v0",
  node: {
    id: "inspect",
    title: "Inspect seams",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["Relevant seams identified."],
    expectedEvidence: ["file references"],
  },
};

describe("background task origin", () => {
  it("normalizes and parses dispatch task-tree origin receipts", () => {
    const normalized = normalizeBackgroundTaskOrigin(ORIGIN);

    expect(normalized).toMatchObject({
      protocol: CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL,
      source: "dispatch_task_tree",
      node: { id: "inspect", lane: "researcher" },
    });
    expect(parseBackgroundTaskOrigin(normalized)).toEqual(ORIGIN);
    expect(sanitizeBackgroundTaskOrigin(ORIGIN)).toEqual(ORIGIN);
  });

  it("rejects malformed or unknown origin receipts", () => {
    expect(parseBackgroundTaskOrigin({ ...normalizeBackgroundTaskOrigin(ORIGIN), protocol: "other" })).toBeUndefined();
    expect(parseBackgroundTaskOrigin({ ...normalizeBackgroundTaskOrigin(ORIGIN), node: { id: "inspect" } })).toBeUndefined();
    expect(parseBackgroundTaskOrigin(null)).toBeUndefined();
  });
});
