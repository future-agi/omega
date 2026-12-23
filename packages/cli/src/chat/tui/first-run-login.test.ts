import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { dotenvKeyLine, shouldAutoOpenLoginMenu, type FirstRunLoginMenuInput } from "./first-run-login.js";

/** A brand-new machine and project: setup opens, nothing is usable, nothing is saved. */
const FIRST_RUN: FirstRunLoginMenuInput = {
  onboarding: true,
  args: [],
  providerConfigured: false,
  reusableLoginDetected: false,
};

describe("shouldAutoOpenLoginMenu: the login menu opens by itself only when connecting a model is the one useful step", () => {
  it("opens on a first run with no model, no saved route and no login to reuse", () => {
    expect(shouldAutoOpenLoginMenu(FIRST_RUN)).toBe(true);
    expect(shouldAutoOpenLoginMenu({ ...FIRST_RUN, savedRoute: {} })).toBe(true);
    expect(shouldAutoOpenLoginMenu({ ...FIRST_RUN, savedRoute: { backend: " ", model: "" } })).toBe(
      true,
    );
  });

  it("keeps the 'won't auto-open' preference: no setup on this launch (dismissed before, a stored login, --backend …) means no menu", () => {
    expect(shouldAutoOpenLoginMenu({ ...FIRST_RUN, onboarding: false })).toBe(false);
  });

  it("never opens when the user asked for the setup guide itself", () => {
    expect(shouldAutoOpenLoginMenu({ ...FIRST_RUN, args: ["--onboarding"] })).toBe(false);
    expect(shouldAutoOpenLoginMenu({ ...FIRST_RUN, args: ["--getstarted"] })).toBe(false);
  });

  it("never opens over something already usable: an environment key, a login to reuse, a saved route", () => {
    expect(shouldAutoOpenLoginMenu({ ...FIRST_RUN, providerConfigured: true })).toBe(false);
    expect(shouldAutoOpenLoginMenu({ ...FIRST_RUN, reusableLoginDetected: true })).toBe(false);
    expect(shouldAutoOpenLoginMenu({ ...FIRST_RUN, savedRoute: { backend: "ollama" } })).toBe(
      false,
    );
    expect(shouldAutoOpenLoginMenu({ ...FIRST_RUN, savedRoute: { model: "qwen3:4b" } })).toBe(
      false,
    );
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
