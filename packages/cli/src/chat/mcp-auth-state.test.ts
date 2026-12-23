import { describe, expect, it } from "vitest";
import { mcpAuthStateAfterConnect, mcpServerAuthState, mcpAuthStateTag } from "./mcp-auth-state.js";

describe("mcpServerAuthState", () => {
  it("a server needing no credentials is ready", () => {
    const r = mcpServerAuthState({ name: "fs", envKeys: [] }, {});
    expect(r.state).toBe("ready");
    expect(r.requiresEnv).toEqual([]);
  });

  it("an arbitrary server with a referenced env var that is UNSET is needs-key", () => {
    const r = mcpServerAuthState({ name: "gh", envKeys: ["GITHUB_TOKEN"] }, {});
    expect(r.state).toBe("needs-key");
    expect(r.missingEnv).toEqual(["GITHUB_TOKEN"]);
    expect(r.hint).toMatch(/never paste a secret in chat/i);
  });

  it("the same server is ready once the env var is present", () => {
    const r = mcpServerAuthState({ name: "gh", envKeys: ["GITHUB_TOKEN"] }, { GITHUB_TOKEN: "ghp_x" });
    expect(r.state).toBe("ready");
    expect(r.missingEnv).toEqual([]);
  });

  it("treats an http authTokenEnv as a required credential", () => {
    const unset = mcpServerAuthState({ name: "r", envKeys: [], authTokenEnv: "REMOTE_TOKEN" }, {});
    expect(unset.state).toBe("needs-key");
    expect(unset.requiresEnv).toEqual(["REMOTE_TOKEN"]);
    const set = mcpServerAuthState({ name: "r", envKeys: [], authTokenEnv: "REMOTE_TOKEN" }, { REMOTE_TOKEN: "t" });
    expect(set.state).toBe("ready");
  });

  it("an empty-string env value counts as UNSET (placeholder, not a real secret)", () => {
    const r = mcpServerAuthState({ name: "gh", envKeys: ["GITHUB_TOKEN"] }, { GITHUB_TOKEN: "" });
    expect(r.state).toBe("needs-key");
  });

  it("a catalog oauth server is needs-oauth regardless of env", () => {
    const r = mcpServerAuthState({ name: "gmail", envKeys: [] }, {}, { auth: "oauth" });
    expect(r.state).toBe("needs-oauth");
    expect(r.hint).toMatch(/oauth/i);
  });

  it("a catalog local-setup server is local-setup", () => {
    const r = mcpServerAuthState({ name: "whatsapp", envKeys: [] }, {}, { auth: "local-setup" });
    expect(r.state).toBe("local-setup");
  });

  it("a catalog api_key server uses the catalog's requiresEnv (authoritative), not raw env keys", () => {
    const r = mcpServerAuthState(
      { name: "notion", envKeys: ["NOTION_TOKEN", "SOME_NON_SECRET"] },
      {},
      { auth: "api_key", requiresEnv: ["NOTION_TOKEN"] }
    );
    expect(r.requiresEnv).toEqual(["NOTION_TOKEN"]); // SOME_NON_SECRET not treated as a credential
    expect(r.state).toBe("needs-key");
  });

  it("3b: a secret stored in-chat satisfies the requirement → ready (not needs-key)", () => {
    const r = mcpServerAuthState({ name: "gh", envKeys: ["GITHUB_TOKEN"] }, {}, undefined, new Set(["GITHUB_TOKEN"]));
    expect(r.state).toBe("ready");
    expect(r.missingEnv).toEqual([]);
  });

  it("NEVER returns a secret value — only names + presence", () => {
    const r = mcpServerAuthState({ name: "gh", envKeys: ["GITHUB_TOKEN"] }, { GITHUB_TOKEN: "ghp_supersecret" });
    expect(JSON.stringify(r)).not.toContain("ghp_supersecret");
  });

  it("tag is human-readable per state", () => {
    expect(mcpAuthStateTag({ state: "ready", requiresEnv: [], missingEnv: [] })).toBe("auth ok");
    expect(mcpAuthStateTag({ state: "needs-key", requiresEnv: ["A"], missingEnv: ["A"] })).toContain("A");
    expect(mcpAuthStateTag({ state: "needs-oauth", requiresEnv: [], missingEnv: [] })).toMatch(/oauth/i);
    expect(mcpAuthStateTag({ state: "local-setup", requiresEnv: [], missingEnv: [] })).toMatch(/setup/i);
  });

  it("what the server answered wins over a config that names no key", () => {
    const configured = mcpServerAuthState({ name: "docs", envKeys: [] }, {});
    expect(mcpAuthStateTag(mcpAuthStateAfterConnect(configured, undefined, "omega mcp login docs"))).toBe("auth ok");
    expect(mcpAuthStateTag(mcpAuthStateAfterConnect(configured, "timeout", "omega mcp login docs"))).toBe("auth ok");
    expect(mcpAuthStateTag(mcpAuthStateAfterConnect(configured, "needs-oauth", "omega mcp login docs"))).toBe("needs sign-in: omega mcp login docs");
    expect(mcpAuthStateTag(mcpAuthStateAfterConnect(configured, "needs-key", "omega mcp login docs"))).toBe("key refused");
  });
});
