import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fullAccessApprovesPageSave } from "./fetched-page-save-consent.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import type { PermissionProfile } from "./permission-profiles.js";

const PAGE = ".omega-artifacts/web-fetch/0f.json";
const cleanup: string[] = [];

afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Puts the machine's admin settings file at a path of its own, holding `content`; no such file when undefined. */
function adminFile(content?: string): void {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-page-save-"));
  cleanup.push(dir);
  const file = path.join(dir, "managed-settings.json");
  if (content !== undefined) writeFileSync(file, content);
  setManagedSettingsSystemPathForTests(file);
}

beforeEach(() => adminFile());

function approves(input: Partial<Parameters<typeof fullAccessApprovesPageSave>[0]> = {}): boolean {
  return fullAccessApprovesPageSave({
    path: PAGE,
    mode: "full-access",
    profile: undefined,
    env: {},
    ...input,
  });
}

const profile = (tools?: PermissionProfile["tools"]): PermissionProfile => ({
  name: "team",
  description: "",
  source: "user",
  mode: "full-access",
  ...(tools !== undefined ? { tools } : {}),
});

describe("saving a fetched page in full access", () => {
  it("is approved by full access and by no other mode", () => {
    expect(approves()).toBe(true);
    for (const mode of ["default", "auto-edit", "plan"] as const)
      expect(approves({ mode }), mode).toBe(false);
  });

  it.each([
    ["asks about web_fetch", { tools: { ask: ["web_fetch"] } }],
    ["asks about web_fetch_many", { tools: { ask: ["web_fetch_*"] } }],
    [
      "asks about writes under the saved-page folder",
      { tools: { ask: ["file_write:.omega-artifacts/*"] } },
    ],
    ["denies file_write", { tools: { deny: ["file_write"] } }],
    ["locks full access", { modes: { disableBypassMode: true } }],
  ])("still asks when the admin file %s", (_label, settings) => {
    adminFile(JSON.stringify(settings));
    expect(approves()).toBe(false);
  });

  it("still asks when the admin file cannot be read as settings, and is approved when it names other tools", () => {
    adminFile("{ not json");
    expect(approves()).toBe(false);
    adminFile(JSON.stringify({ tools: { ask: ["shell"] } }));
    expect(approves()).toBe(true);
  });

  it("follows the permission profile's ask rule too", () => {
    expect(approves({ profile: profile({ ask: ["web_fetch"] }) })).toBe(false);
    expect(approves({ profile: profile() })).toBe(true);
  });
});
