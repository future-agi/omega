import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { dotenvKeyLine, shouldAutoOpenLoginMenu } from "./first-run-login.js";

describe("shouldAutoOpenLoginMenu: the ways to connect open by themselves", () => {
  it("when the first questions open because nothing is set up", () => {
    expect(shouldAutoOpenLoginMenu({ onboarding: true, args: [] })).toBe(true);
    expect(shouldAutoOpenLoginMenu({ onboarding: false, args: [] })).toBe(false);
  });

  it("not over the tour that somebody asked for", () => {
    expect(shouldAutoOpenLoginMenu({ onboarding: true, args: ["--onboarding"] })).toBe(false);
    expect(shouldAutoOpenLoginMenu({ onboarding: true, args: ["--getstarted"] })).toBe(false);
  });
});

describe("dotenvKeyLine: a provider key in the .env of a trusted folder", () => {
  it("names the variable and the one command that uses it, never the value; says nothing without a provider key", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-dotenv-"));
    const env = { OMEGA_HOME: path.join(root, "home") } as NodeJS.ProcessEnv;
    try {
      expect(dotenvKeyLine(undefined, env)).toBeUndefined();
      writeFileSync(path.join(root, ".env"), 'PORT=3000\nGROQ_API_KEY="test-dotenv-value"\n');
      expect(dotenvKeyLine(root, env)).toBeUndefined(); // not trusted: that file could set anything
      recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "fixture-trusted", env });
      expect(dotenvKeyLine(root, env)).toContain("GROQ_API_KEY is in this folder's .env");
      expect(dotenvKeyLine(root, env)).toContain("omega --env-file .env chat");
      expect(dotenvKeyLine(root, env)).not.toContain("test-dotenv-value");
      writeFileSync(path.join(root, ".env"), "PORT=3000\nGROQ_API_KEY=\n");
      expect(dotenvKeyLine(root, env)).toBeUndefined();
      rmSync(path.join(root, ".env"));
      expect(dotenvKeyLine(root, env)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
