/** The company's hooks run in every folder. A project's own hooks file adds to them and takes nothing away, also when it cannot be read. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { loadWorkspaceLifecycleHooks, runWorkspaceLifecycleHooks } from "./lifecycle-hooks.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";

const made: string[] = [];
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-company-hooks-"));
  made.push(dir);
  return dir;
};

/** A hook that is a line for node, so it is the same on every system: the shell of Windows knows no `;` and no `true`. */
const js = (code: string) => ({ command: [process.execPath, "-e", code] });
const idle = js("");
const own = JSON.stringify({ hooks: { PreToolUse: [idle] } });
/** The most hooks that one event may have. They are switched off, and still take their places. */
const many = (): unknown => Array.from({ length: 32 }, () => ({ ...idle, enabled: false }));

it.each([
  ["there is none", undefined],
  ["it is whole", own],
  ["it is no JSON", "{ not json"],
  [
    "one entry of it is not valid",
    JSON.stringify({ hooks: { PreToolUse: [idle], NoSuchEvent: [idle] } }),
  ],
  ["none of it is valid", JSON.stringify({ hooks: "all" })],
  [
    "it has as many hooks as there may be",
    JSON.stringify({ hooks: { SessionStart: many(), UserPromptSubmit: many() } }),
  ],
  [
    "it has as many before a step as there may be",
    JSON.stringify({ hooks: { PreToolUse: many() } }),
  ],
  ["it is a folder", "folder"],
  ["it leads out of the project", "link"],
] as const)(
  "the company's hook refuses a step, whatever the project's hooks file is: %s",
  async (_name, text) => {
    const root = folder();
    const workspaceRoot = path.join(root, "project");
    const file = path.join(workspaceRoot, ".omega", "hooks.json");
    mkdirSync(path.dirname(file), { recursive: true });
    if (text === "folder") mkdirSync(file);
    else if (text === "link") {
      writeFileSync(path.join(root, "elsewhere.json"), own);
      symlinkSync(path.join(root, "elsewhere.json"), file);
    } else if (text !== undefined) writeFileSync(file, text);
    const company = path.join(root, "company.json");
    const refuses = js("console.error('by the company'); process.exit(2);");
    writeFileSync(company, JSON.stringify({ hooks: { PreToolUse: [refuses] } }));
    setManagedSettingsSystemPathForTests(company);
    const env = { PATH: process.env.PATH ?? "", HOME: root, OMEGA_HOME: path.join(root, "home") };
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test", env });

    const ran = await runWorkspaceLifecycleHooks({
      workspaceRoot,
      event: "PreToolUse",
      toolName: "file_write",
      env,
    });
    expect(ran.blocked).toBe(true);
    expect(ran.blockReason).toContain("by the company");
    // What shows the hooks (/status) counts them as running too, and there are no more than may be.
    const loaded = loadWorkspaceLifecycleHooks({ workspaceRoot, env });
    expect(loaded.ok || loaded.partial).toBe(true);
    expect(loaded.totalHooks).toBeLessThanOrEqual(64);
  },
);
