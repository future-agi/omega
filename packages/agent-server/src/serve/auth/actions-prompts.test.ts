// Prompts are a serve resource: each operation has its own row, the one that creates a prompt stamps it, and the prompt reads
// and writes are scoped by the allow's filter. A project's handler map can name the resource.
import { describe, expect, it } from "vitest";
import { authKeyValid } from "./python-auth.js";
import { SERVE_ACTION_TABLE, STAMPING_OPERATIONS, serveThreadScopeOf, serveThreadStampOf } from "./actions.js";

const ROWS: Record<string, [string, string]> = {
  listPrompts: ["prompts", "search"],
  listPromptVersions: ["prompts", "read"],
  getPromptVersion: ["prompts", "read"],
  listPromptTags: ["prompts", "read"],
  getPromptTag: ["prompts", "read"],
  createPromptVersion: ["prompts", "create"],
  setPromptTag: ["prompts", "update"],
  deletePromptTag: ["prompts", "delete"]
};

describe("serve prompts", () => {
  it("classifies every prompt operation under the prompts resource", () => {
    for (const [operationId, [resource, action]] of Object.entries(ROWS)) {
      expect({ operationId, row: SERVE_ACTION_TABLE[operationId] }).toEqual({ operationId, row: { resource, action } });
    }
  });

  it("stamps only the write that creates a prompt, and scopes every prompt operation by the allow's filter", () => {
    expect(STAMPING_OPERATIONS).toContain("createPromptVersion");
    expect(STAMPING_OPERATIONS).not.toContain("setPromptTag");
    expect({ ...serveThreadStampOf("createPromptVersion", { allow: true, metadata: { owner: "a" } }) }).toEqual({ owner: "a" });
    expect(serveThreadStampOf("createPromptVersion", { allow: true, metadata: { owner: 5 as unknown as string } })).toBeNull();
    for (const operationId of Object.keys(ROWS)) {
      expect({ [operationId]: { ...serveThreadScopeOf(operationId, { allow: true, filter: { owner: "a" } }) } }).toEqual({ [operationId]: { owner: "a" } });
      expect(serveThreadScopeOf(operationId, { allow: true })).toBeUndefined();
      expect(serveThreadScopeOf(operationId, { allow: true, filter: { owner: 5 as unknown as string } })).toBeNull();
    }
  });

  it("accepts the prompts resource as a project handler key", () => {
    for (const key of ["prompts", "prompts:read", "prompts:search", "prompts:create", "prompts:update", "prompts:delete"]) expect(authKeyValid(key)).toBe(true);
    expect(authKeyValid("prompts:publish")).toBe(false);
  });
});
