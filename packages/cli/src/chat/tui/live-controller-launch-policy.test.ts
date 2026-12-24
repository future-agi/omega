// The full-screen chat checks the start again with the session's provider, and blames the managed settings only when
// they are the reason.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController } from "./types.js";

let root = "";
let controller: ChatTuiController | undefined;

afterEach(async () => {
  await controller?.shutdown?.();
  controller = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

/** Everything the screen was told while it started with this profile. */
async function start(profile: unknown): Promise<string> {
  root = mkdtempSync(path.join(tmpdir(), "omega-launch-policy-"));
  const home = path.join(root, "home");
  mkdirSync(home);
  writeFileSync(path.join(home, "permission-profiles.json"), JSON.stringify({ mine: profile }));
  const told: unknown[] = [];
  const tell = (event: unknown) => void told.push(event);
  controller = createLiveTuiController({
    io: {
      memory: new InMemoryMemoryStore(),
      workspace: root,
      env: { HOME: root, OMEGA_HOME: home },
      provider: { id: "stub", supports: ["text"], generate: async () => ({ content: "ok" }) },
    },
    args: ["--no-society-auto", "--permission-profile", "mine"],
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
