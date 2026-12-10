import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { projectChatConfigPath, readJsonFileSafely } from "./config.js";
import {
  persistOnboardingDismissal,
  persistOnboardingProviderChoice,
  readOnboardingDismissal,
} from "./onboarding-persistence.js";

const workspaces: string[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0)) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

function makeWorkspace(): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-onboarding-persist-"));
  workspaces.push(workspace);
  return workspace;
}

// A real config a user cares about, broken by ONE bad byte (the trailing comma). Before finding 6
// was fixed, the wizard-dismissal write rebuilt this from `{}` into {"setup":{"dismissedAt":…}}.
const CORRUPT = [
  "{",
  '  "setup": { "completedAt": "2026-01-01T00:00:00.000Z" },',
  '  "projectInstructions": "keep tests green",',
  '  "tokenBudget": 50000,',
  '  "costBudgetUsd": 25,',
  "}",
].join("\n");

function corruptWorkspace(): { workspace: string; file: string } {
  const workspace = makeWorkspace();
  const file = projectChatConfigPath(workspace);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, CORRUPT, "utf8");
  return { workspace, file };
}

describe("finding 6 — corrupt chat.config.json is never silently rebuilt by onboarding writers", () => {
  it("the near-automatic destruction path (corrupt config ⇒ wizard auto-opens ⇒ Esc) REFUSES instead of clobbering", () => {
    const { workspace, file } = corruptWorkspace();
    // The user hits Esc; App calls persistOnboardingDismissal. It must throw — loudly — not write.
    expect(() => persistOnboardingDismissal({ workspaceRoot: workspace })).toThrow(/refusing to overwrite/);
    // The original is preserved byte-for-byte: NOT reduced to {"setup":{"dismissedAt":…}}.
    expect(readFileSync(file, "utf8")).toBe(CORRUPT);
  });

  it("the refusal quarantines a byte-for-byte copy to chat.config.json.corrupt-<ts> for repair", () => {
    const { workspace, file } = corruptWorkspace();
    expect(() => persistOnboardingDismissal({ workspaceRoot: workspace })).toThrow(/preserved at/);
    const quarantined = readdirSync(path.dirname(file)).filter((name) => name.startsWith("chat.config.json.corrupt-"));
    expect(quarantined.length).toBeGreaterThan(0);
    expect(readFileSync(path.join(path.dirname(file), quarantined[0]!), "utf8")).toBe(CORRUPT);
  });

  it("persistOnboardingProviderChoice refuses the same way — configured AND keyless", () => {
    const { workspace, file } = corruptWorkspace();
    expect(() =>
      persistOnboardingProviderChoice({ workspaceRoot: workspace, backend: "anthropic", model: "m", configured: true })
    ).toThrow(/refusing to overwrite/);
    expect(() =>
      persistOnboardingProviderChoice({ workspaceRoot: workspace, backend: "anthropic", model: "m", configured: false })
    ).toThrow(/refusing to overwrite/);
    expect(readFileSync(file, "utf8")).toBe(CORRUPT);
  });
});

describe("onboarding persistence happy path (unchanged by the guard)", () => {
  it("dismissal stamps setup.dismissedAt atomically (owner-only, no temp leftovers), preserving other keys", () => {
    const workspace = makeWorkspace();
    const file = projectChatConfigPath(workspace);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ projectInstructions: "keep tests green", tokenBudget: 50000 }), "utf8");

    const saved = persistOnboardingDismissal({ workspaceRoot: workspace, now: () => new Date("2026-07-05T10:00:00Z") });

    expect(saved.dismissedAt).toBe("2026-07-05T10:00:00.000Z");
    expect(readOnboardingDismissal(workspace)).toBe("2026-07-05T10:00:00.000Z");
    const raw = readJsonFileSafely(file);
    expect(raw?.projectInstructions).toBe("keep tests green");
    expect(raw?.tokenBudget).toBe(50000);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(path.dirname(file)).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  it("a missing config file is still a fresh write (no refusal on first run)", () => {
    const workspace = makeWorkspace();
    const outcome = persistOnboardingProviderChoice({
      workspaceRoot: workspace,
      backend: "anthropic",
      model: "claude-opus-4-8",
      configured: true,
      now: () => new Date("2026-07-05T10:00:00Z"),
    });
    expect(outcome.setupCompleted).toBe(true);
    const raw = readJsonFileSafely(projectChatConfigPath(workspace));
    expect(raw?.backend).toBe("anthropic");
  });
});
