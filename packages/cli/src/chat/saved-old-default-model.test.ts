import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VENDOR_PROFILES } from "../connect/backend.js";
import { resolveChatBackend } from "./backend-resolution.js";
import {
  augmentArgsWithConfig,
  loadChatConfig,
  persistDefaultUserChatBackend,
  repairDefaultUserChatBackendOnLogout,
  setProjectChatModelChoice,
} from "./config.js";
import { oldDefaultModel } from "./old-default-models.js";
import { persistOnboardingProviderChoice } from "./onboarding-persistence.js";
import { startTuiModelSwitch } from "./tui/model-switch-action.js";

const DEEPSEEK = VENDOR_PROFILES.deepseek.defaultModel;
const ANTHROPIC = VENDOR_PROFILES.anthropic.defaultModel;
const GOOGLE = VENDOR_PROFILES.google.defaultModel;

let root: string;
let home: string;
let workspace: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-saved-old-default-"));
  home = path.join(root, "home");
  workspace = path.join(root, "work");
  mkdirSync(home);
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  env = {
    OMEGA_HOME: home,
    DEEPSEEK_API_KEY: "test-key",
    ANTHROPIC_API_KEY: "test-key",
    GEMINI_API_KEY: "test-key",
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const userFile = () => path.join(home, "config.json");
const projectFile = () => path.join(workspace, ".omega", "chat.config.json");
/** A settings file without its schema version, which every new file starts with. */
const read = (file: string): Record<string, unknown> => {
  const settings = JSON.parse(readFileSync(file, "utf8"));
  delete settings._configVersion;
  return settings;
};
const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));

/** One start of a chat: `interactive` hands notices to the chat, a script gets them on stderr. */
async function start(
  args: readonly string[] = [],
  interactive = false,
): Promise<{ model: string | undefined; lines: string[] }> {
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(
    (text) => (lines.push(String(text).trimEnd()), true),
  );
  const config = loadChatConfig(workspace, env);
  const resolved = await resolveChatBackend({ env }, augmentArgsWithConfig(args, config), {
    config,
    ...(interactive ? { onNotice: (line: string) => void lines.push(line) } : {}),
  });
  vi.restoreAllMocks();
  if (!resolved.ok) throw new Error(resolved.message);
  return { model: resolved.model, lines };
}

describe("a saved model that is an ended Omega default", () => {
  it("is replaced by the current default, said once, and taken out of the settings", async () => {
    write(userFile(), { backend: "deepseek", model: "deepseek-chat", mcpServers: [] });
    const line = `deepseek-chat has ended at ${VENDOR_PROFILES.deepseek.label}; using ${DEEPSEEK}. To choose another: /model`;
    expect(await start()).toEqual({ model: DEEPSEEK, lines: [line] });
    expect(read(userFile())).toEqual({ backend: "deepseek", mcpServers: [] });
    expect(await start()).toEqual({ model: DEEPSEEK, lines: [] });
  });

  it("is taken out of a linked settings file without replacing the link", async () => {
    const linked = path.join(root, "dotfiles.json");
    write(linked, { backend: "deepseek", model: "deepseek-chat" });
    symlinkSync(linked, userFile());
    expect((await start()).model).toBe(DEEPSEEK);
    expect(lstatSync(userFile()).isSymbolicLink()).toBe(true);
    expect(read(linked)).toEqual({ backend: "deepseek" });
  });

  it("is found under a provider alias and in a nested chat section", async () => {
    write(userFile(), { chat: { backend: "deepseek", model: "deepseek-chat" }, theme: "dark" });
    expect((await start()).model).toBe(DEEPSEEK);
    expect(read(userFile())).toEqual({ chat: { backend: "deepseek" }, theme: "dark" });
    // Moonshot ended this one in May 2026.
    expect(
      oldDefaultModel("kimi", "kimi-k2-0711-preview", new Date("2026-12-23T12:00:00Z")),
    ).toEqual({ ended: true });
    // The provider named the last day: until then the model still works.
    expect(oldDefaultModel("openai", "gpt-4o", new Date("2027-01-13T12:00:00Z"))).toEqual({
      ended: false,
    });
    expect(oldDefaultModel("openai", "gpt-4o", new Date("2027-01-14T00:00:00Z"))).toEqual({
      ended: true,
    });
  });

  it("stays, without a word, when the requests go to a server of the person's own", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-14T00:00:00Z") });
    try {
      const own = { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "http://127.0.0.1:4000/v1" };
      write(userFile(), { backend: "openai", model: "gpt-4o" });
      env = { ...env, ...own };
      for (const interactive of [false, true])
        expect(await start([], interactive)).toEqual({ model: "gpt-4o", lines: [] });
      expect(read(userFile())).toEqual({ backend: "openai", model: "gpt-4o" });
      env = { ...env, OPENAI_BASE_URL: "https://api.openai.com/v1" };
      expect((await start()).model).toBe("gpt-6.2-sol");
      // A ChatGPT sign-in does not go to the address, unless a key is set beside it.
      write(path.join(home, "connect.json"), { credentials: { openai: { authMode: "oauth" } } });
      const saved = { backend: "openai", model: "gpt-5.6-terra" };
      write(userFile(), saved);
      const { OPENAI_API_KEY: _key, ...signedIn } = { ...env, ...own };
      expect(loadChatConfig(workspace, signedIn).model).toBeUndefined();
      expect(loadChatConfig(workspace, { ...env, ...own }).model).toBe("gpt-5.6-terra");
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the settings alone when this start names a model", async () => {
    write(userFile(), { backend: "deepseek", model: "deepseek-chat" });
    expect(await start(["--model", "deepseek-chat"])).toEqual({
      model: "deepseek-chat",
      lines: [],
    });
    expect(read(userFile()).model).toBe("deepseek-chat");
  });

  it("is replaced when first-run setup wrote it into the project, not when the person picked it there", async () => {
    write(projectFile(), {
      backend: "deepseek",
      model: "deepseek-chat",
      setup: { completedAt: "2026-12-19T10:00:00.000Z" },
    });
    expect((await start()).model).toBe(DEEPSEEK);
    expect(Object.hasOwn(read(projectFile()), "model")).toBe(false);

    setProjectChatModelChoice(workspace, "deepseek", "deepseek-chat");
    const picked = await start();
    expect(picked.model).toBe("deepseek-chat");
    expect(picked.lines).toEqual([
      `deepseek-chat has ended at ${VENDOR_PROFILES.deepseek.label}. To choose another: /model ${DEEPSEEK}`,
    ]);
    expect(read(projectFile()).model).toBe("deepseek-chat");
  });

  it("/model with a provider alone saves the provider, not the default it runs on", async () => {
    for (const model of [VENDOR_PROFILES.openai.defaultModel, "gpt-4o"]) {
      const action = startTuiModelSwitch(
        { switchModel: async () => ({ ok: true, vendor: "openai", model, providerId: model }) },
        "openai",
        undefined,
        { workspaceRoot: workspace },
      );
      expect(action.kind === "controller-switch" && (await action.result)).toMatchObject({
        savedForProject: true,
      });
      expect(read(projectFile())).toEqual({ backend: "openai" });
    }
    setProjectChatModelChoice(workspace, "openai", "gpt-4o");
    expect(read(projectFile())).toEqual({ backend: "openai", model: "gpt-4o" });
  });

  it("is never changed in a project file a person wrote", async () => {
    write(projectFile(), { backend: "deepseek", model: "deepseek-chat" });
    expect((await start()).model).toBe("deepseek-chat");
    expect(read(projectFile()).model).toBe("deepseek-chat");
  });

  it("is replaced by a new login or setup of the same provider", () => {
    write(userFile(), { backend: "deepseek", model: "deepseek-chat" });
    expect(persistDefaultUserChatBackend(home, "deepseek", DEEPSEEK, { onlyIfUnset: true })).toBe(
      true,
    );
    expect(read(userFile())).toEqual({ backend: "deepseek" });
  });
});

describe("a saved model that is an old Omega default and still works", () => {
  it("stays, and only an interactive chat offers the new default, once", async () => {
    write(userFile(), { backend: "google", model: "gemini-2.5-flash" });
    expect(await start()).toEqual({ model: "gemini-2.5-flash", lines: [] });
    const offer = await start([], true);
    expect(offer.model).toBe("gemini-2.5-flash");
    expect(offer.lines).toEqual([
      `Your saved model gemini-2.5-flash was Omega's default for ${VENDOR_PROFILES.google.label}; the default is now ${GOOGLE}. To switch: /model ${GOOGLE}`,
    ]);
    expect((await start([], true)).lines).toEqual([]);
    expect(persistDefaultUserChatBackend(home, "google", GOOGLE)).toBe(true);
    expect(read(userFile()).model).toBe("gemini-2.5-flash");
  });

  it("is not offered a dearer default", async () => {
    write(userFile(), { backend: "anthropic", model: "claude-sonnet-4-6" });
    expect(await start([], true)).toEqual({ model: "claude-sonnet-4-6", lines: [] });
  });

  it("is not named when the project's own model is in use", async () => {
    write(userFile(), { backend: "google", model: "gemini-2.5-flash" });
    write(projectFile(), { backend: "google", model: "gemini-2.5-pro" });
    expect(await start([], true)).toEqual({ model: "gemini-2.5-pro", lines: [] });
    write(userFile(), { backend: "deepseek", model: "deepseek-chat" });
    write(projectFile(), { backend: "deepseek", model: "deepseek-v4-pro" });
    expect(await start([], true)).toEqual({ model: "deepseek-v4-pro", lines: [] });
  });
});

describe("Omega's own default is not saved like a choice", () => {
  it("login, logout fallback and first-run setup save the provider only", () => {
    persistDefaultUserChatBackend(home, "deepseek", DEEPSEEK);
    expect(read(userFile())).toEqual({ backend: "deepseek" });
    repairDefaultUserChatBackendOnLogout(home, "deepseek", {
      backend: "anthropic",
      model: ANTHROPIC,
    });
    expect(read(userFile())).toEqual({ backend: "anthropic" });
    expect(
      persistOnboardingProviderChoice({
        workspaceRoot: workspace,
        backend: "deepseek",
        model: DEEPSEEK,
      }).model,
    ).toBe(DEEPSEEK);
    expect(read(projectFile())).toMatchObject({ backend: "deepseek", setup: {} });
    expect(Object.hasOwn(read(projectFile()), "model")).toBe(false);
  });

  it("a model named by the person is saved and kept", () => {
    persistDefaultUserChatBackend(home, "deepseek", "deepseek-v4-pro");
    expect(read(userFile()).model).toBe("deepseek-v4-pro");
    persistDefaultUserChatBackend(home, "deepseek", DEEPSEEK);
    expect(read(userFile()).model).toBe("deepseek-v4-pro");
  });

  it("the user's model still goes to a hand-written project that names only another provider", () => {
    for (const [backend, model, project] of [
      ["anthropic", "claude-haiku-4-5", "claude-code"],
      ["openai", "gpt-4.1", "gateway"],
      ["anthropic", "anthropic/claude-haiku-4.5", "openrouter"],
    ]) {
      write(userFile(), { backend, model });
      write(projectFile(), { backend: project });
      expect(loadChatConfig(workspace, env)).toMatchObject({ backend: project, model });
    }
  });

  it("a project from first-run setup runs on its provider's default, not on the user's model for another one", async () => {
    write(userFile(), { backend: "anthropic", model: "claude-haiku-4-5" });
    persistOnboardingProviderChoice({
      workspaceRoot: workspace,
      backend: "deepseek",
      model: DEEPSEEK,
    });
    expect(await start()).toEqual({ model: DEEPSEEK, lines: [] });
  });

  it("an unreadable notice file never stops a chat", async () => {
    write(userFile(), { backend: "google", model: "gemini-2.5-flash" });
    writeFileSync(path.join(home, "default-model-notices.json"), "{broken");
    expect((await start([], true)).lines).toHaveLength(1);
    expect(existsSync(path.join(home, "default-model-notices.json"))).toBe(true);
  });
});
