import { afterEach, describe, expect, it } from "vitest";
import { CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL, parseBackgroundWorkflowRunRef } from "./background-workflow-ref.js";

const polluted: string[] = [];

function pollute(key: string, value: unknown): void {
  Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
  polluted.push(key);
}

afterEach(() => {
  for (const key of polluted.splice(0)) delete (Object.prototype as Record<string, unknown>)[key];
});

function refWithoutScope(): Record<string, unknown> {
  return {
    protocol: CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL,
    command: "/review",
    workflowId: "review",
    workflowPath: "/tmp/workflows/review.json",
    storePath: "/tmp/store",
    phase: "running",
  };
}

describe("parseBackgroundWorkflowRunRef own fields", () => {
  it("refuses a ref without its own scope when Object.prototype.scope is polluted", () => {
    pollute("scope", "user");
    expect(parseBackgroundWorkflowRunRef(refWithoutScope())).toBeUndefined();
  });

  it("keeps a ref's own scope when Object.prototype.scope is polluted", () => {
    pollute("scope", "user");
    expect(parseBackgroundWorkflowRunRef({ ...refWithoutScope(), scope: "workspace" })?.scope).toBe("workspace");
  });

  it("parses an own scope on a clean prototype", () => {
    expect(parseBackgroundWorkflowRunRef({ ...refWithoutScope(), scope: "user" })?.scope).toBe("user");
    expect(parseBackgroundWorkflowRunRef(refWithoutScope())).toBeUndefined();
  });
});
