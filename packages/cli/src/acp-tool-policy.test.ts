import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AcpPromptContext } from "@omega/agent-server/acp";
import { createOmegaAcpBackend } from "@omega/agent-server/acp";
import type { ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { permittedAcpBackend } from "./ide-command.js";

describe("managed settings for the agent of an editor", () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-acp-rules-")));
    root = base;
    file = path.join(base, "managed-settings.json");
    setManagedSettingsSystemPathForTests(file);
  });

  afterEach(() => {
    setManagedSettingsSystemPathForTests(undefined);
    rmSync(root, { recursive: true, force: true });
  });

  /** One turn of `omega acp` in which the model writes a.txt and runs a command; the person says yes to everything. */
  async function turn(settings: string, mode: AcpPromptContext["session"]["mode"] = "default") {
    writeFileSync(file, settings);
    for (const name of ["a.txt", "ran.txt"]) rmSync(path.join(root, name), { force: true });
    let step = 0;
    const provider: ModelProvider = {
      id: "acp-fixture-model",
      supports: ["text"],
      async generate() {
        step += 1;
        return step > 1
          ? { content: "Done." }
          : {
              content: "",
              toolCalls: [
                { id: "w", name: "file_write", arguments: { path: "a.txt", content: "a" } },
                { id: "s", name: "shell", arguments: { command: "touch ran.txt" } },
              ],
            };
      },
    };
    let asked = 0;
    // The path test seam moves the CLI's reader only; the server looks where the environment says.
    const env = { HOME: root, OMEGA_MANAGED_SETTINGS_PATH: file };
    await permittedAcpBackend(env, () => provider, createOmegaAcpBackend).runPrompt({
      session: {
        sessionId: "acp-rules",
        cwd: root,
        mode,
        mcpServers: [],
        history: [],
        createdAt: "",
        updatedAt: "",
      },
      prompt: [{ type: "text", text: "Go on." }],
      signal: new AbortController().signal,
      emitUpdate: () => undefined,
      requestPermission: async () => {
        asked += 1;
        return { outcome: "selected", optionId: "allow_once" };
      },
    });
    return {
      asked,
      wrote: existsSync(path.join(root, "a.txt")),
      ran: existsSync(path.join(root, "ran.txt")),
    };
  }

  it.each<[string, AcpPromptContext["session"]["mode"], object]>([
    ["{}", "default", { asked: 2, wrote: true, ran: true }],
    ["{}", "full-access", { asked: 0, wrote: true, ran: true }],
    ['{"tools":{"deny":["shell"]}}', "full-access", { asked: 0, wrote: true, ran: false }],
    ['{"tools":{"ask":["file_write"]}}', "full-access", { asked: 1, wrote: true, ran: true }],
    [
      '{"modes":{"disableFullAccessMode":true}}',
      "full-access",
      { asked: 2, wrote: true, ran: true },
    ],
    ['{"modes":{"allowedModes":["plan"]}}', "default", { asked: 0, wrote: false, ran: false }],
    ['{"sandbox":{"confineShell":"required"}}', "default", { asked: 1, wrote: true, ran: false }],
  ])("keeps to %s in %s", async (settings, mode, expected) => {
    expect(await turn(settings, mode)).toEqual(expected);
  });

  it("does nothing at all while the settings cannot be read", async () => {
    await expect(turn("{ not json", "full-access")).rejects.toThrow(
      /managed settings failed closed/u,
    );
    expect(existsSync(path.join(root, "a.txt"))).toBe(false);
  });
});
