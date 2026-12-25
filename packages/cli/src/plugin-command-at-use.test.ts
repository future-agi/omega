import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import {
  type ChatSlashRuntimeContext,
  registerChatSlashExtensions,
} from "./chat/slash-command-runtime.js";
import { ChatSlashRegistry } from "./chat-slash-registry.js";
import { pluginCommand } from "./plugin-command.js";

let root: string;
const inRoot = (name: string): string => path.join(root, name);
const trust = (decision: "trusted" | "reduced"): unknown =>
  recordDirectoryTrustDecision({
    workspaceRoot: inRoot("work"),
    decision,
    sessionId: "fixture",
    env: { OMEGA_HOME: inRoot("home") },
  });

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "omega-plugin-use-"));
  for (const folder of ["home", "work", "plugin/.claude-plugin", "plugin/commands", "plugin/docs"])
    mkdirSync(inRoot(folder), { recursive: true });
  writeFileSync(
    inRoot("plugin/.claude-plugin/plugin.json"),
    JSON.stringify({ name: "sample", version: "1.0.0", description: "A sample" }),
  );
  writeFileSync(inRoot("plugin/commands/hello.md"), "Say hello.");
  writeFileSync(inRoot("plugin/docs/notes.txt"), "Notes.");
  vi.stubEnv("OMEGA_HOME", inRoot("home"));
  trust("trusted");
  expect(
    await pluginCommand(["install", inRoot("plugin"), "--yes"], { stdout: () => undefined }),
  ).toBe(0);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

it.each([
  [
    "a file of the plugin was changed",
    () => writeFileSync(inRoot("plugin/docs/notes.txt"), "Other."),
  ],
  ["the folder is not trusted any more", () => trust("reduced")],
])("a chat that is open does not run a plugin's command after %s", (_what, change) => {
  const registry = new ChatSlashRegistry<ChatSlashRuntimeContext>();
  registerChatSlashExtensions(registry, {
    workspaceRoot: inRoot("work"),
    io: { stdout: { write: () => true } },
    json: true,
  } as unknown as Parameters<typeof registerChatSlashExtensions>[1]);
  const command = "/plugin:claude.sample:hello";
  expect(registry.resolve(command)?.command.name).toBe(command);
  change();
  expect(registry.resolve(command)).toBeUndefined();
});
