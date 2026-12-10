import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelResponse } from "@omega/core";

// Line-mode chat builds the `/browser` surface once at startup. The real chat command, tool runtime and slash composition
// run; both seams are passthrough spies, so the test reads the object the composition received and the object the tool
// runtime built, and requires them to be the same object.
vi.mock("@omega/browser-tools-provider", () => ({
  chromiumExecutableAvailable: () => true,
  createOmegaPlaywrightBrowserToolsProvider: () => ({
    close: async () => {},
    lockAgentInput: () => {},
    unlockAgentInput: () => {},
    isAgentInputLocked: () => false,
  }),
  createBrowserToolsForProvider: () => [],
  createOmegaBrowserTools: () => [],
}));
vi.mock("./tool-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tool-runtime.js")>();
  return { ...actual, createChatToolRuntime: vi.fn(actual.createChatToolRuntime) };
});
vi.mock("./slash-command-composition.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./slash-command-composition.js")>();
  return { ...actual, createChatSlashComposition: vi.fn(actual.createChatSlashComposition) };
});

import { chatCommand } from "../chat-command.js";
import { createChatToolRuntime } from "./tool-runtime.js";
import { createChatSlashComposition } from "./slash-command-composition.js";

const dirs: string[] = [];
afterEach(() => {
  vi.mocked(createChatToolRuntime).mockClear();
  vi.mocked(createChatSlashComposition).mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class IdleProvider implements ModelProvider {
  readonly id = "fixture-idle";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> { return { content: "unused" }; }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

describe("line-mode chat: the startup slash composition's browser origin policy", () => {
  it("is the tool runtime's own object, not a copy or a re-read of the config", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-line-identity-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-line-identity-ws-"));
    dirs.push(home, workspace);
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, "config.json"), JSON.stringify({
      browser: { deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true },
    }), "utf8");
    let output = "";
    await chatCommand(["--model", "fixture-idle", "--session", "x-line-identity"], {
      stdout: { write: (value: string) => ((output += value), true) },
      isTty: false,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      provider: new IdleProvider(),
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: lines(["/exit"]),
      confirm: async () => true,
    });
    expect(output).not.toContain("Error");

    const runtimeResults = vi.mocked(createChatToolRuntime).mock.results;
    expect(runtimeResults).toHaveLength(1);
    const toolPolicy = (await runtimeResults[0]!.value).browserOriginPolicy;
    expect(toolPolicy).toEqual({ allowedOrigins: null, deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true });

    const compositions = vi.mocked(createChatSlashComposition).mock.calls;
    expect(compositions).toHaveLength(1);
    expect(compositions[0]![0].browserOriginPolicy).toBe(toolPolicy);
  }, 60_000);
});
