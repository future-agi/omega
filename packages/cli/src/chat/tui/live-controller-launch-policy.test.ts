// The full-screen chat checks the start again with the session's provider, and blames the managed settings only when
// they are the reason.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController } from "./types.js";

let root = "";
let controller: ChatTuiController | undefined;

afterEach(async () => {
  await controller?.shutdown?.();
  controller = undefined;
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

/** Everything the screen was told while it started with this profile. */
async function start(profile: unknown, managed?: unknown, ...args: string[]): Promise<string> {
  root = mkdtempSync(path.join(tmpdir(), "omega-launch-policy-"));
  const home = path.join(root, "home");
  mkdirSync(home);
  writeFileSync(path.join(home, "permission-profiles.json"), JSON.stringify({ mine: profile }));
  if (managed !== undefined) {
    const file = path.join(root, "managed.json");
    writeFileSync(file, JSON.stringify(managed));
    setManagedSettingsSystemPathForTests(file, process.getuid?.() ?? 0);
  }
  const told: unknown[] = [];
  const tell = (event: unknown) => void told.push(event);
  controller = createLiveTuiController({
    io: {
      memory: new InMemoryMemoryStore(),
      workspace: root,
      env: { HOME: root, OMEGA_HOME: home },
      provider: { id: "stub", supports: ["text"], generate: async () => ({ content: "ok" }) },
    },
    args: ["--no-society-auto", "--permission-profile", "mine", ...args],
    workspaceRoot: root,
  });
  await controller.start({
    onMessage: tell,
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: tell,
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  });
  return JSON.stringify(told);
}

it("says why a permission profile is not used, without the managed settings", async () => {
  const told = await start({ mode: "plan", tools: { denny: ["terminal_exec"] } });
  expect(told).toContain('Permission profile \\"mine\\" was not used');
  expect(told).toContain("Correct it as the message says");
  expect(told).not.toMatch(/managed.settings/i);
}, 45_000);

it("shows what has no effect, and starts", async () => {
  const told = await start({ mode: "plan", extends: "readonly" });
  expect(told).toContain('\\"extends\\" is not read');
  expect(told).not.toContain("not started");
}, 45_000);

it("shows which of two network rules is used, once", async () => {
  const profile = { mode: "default", sandboxNetwork: "off" };
  const told = await start(profile, undefined, "--sandbox-network", "full");
  expect(told.split("--sandbox-network full is used instead of")).toHaveLength(2);
}, 45_000);

it("shows the way out of a network the sandbox refuses", async () => {
  const told = await start({ mode: "default", sandboxNetwork: "allowlist", colour: "red" });
  expect(told).toContain('has a part without effect: \\"colour\\" is not read');
  expect(told).toContain("needs a non-empty egressAllowlist");
  expect(told).toContain("Correct it as the message says");
  expect(told).toContain(
    "Add --sandbox-egress-allowlist <host,host>, or use --sandbox-network off",
  );
}, 45_000);

it("shows a key of the managed settings that is not in force once, and starts", async () => {
  const told = await start({ mode: "plan" }, { tools: { deny: "terminal_exec" } });
  expect(told.split("tools.deny is not a list")).toHaveLength(2);
  // The screen writes `~` for the home folder, and the folder for temporary files may be in it.
  expect(told).toMatch(/managed settings in [^ ]*managed\.json: tools\.deny/);
  expect(told).toContain("so it is NOT in force");
}, 45_000);
