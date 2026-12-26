import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { sayUnknownShellConfinement } from "../shell-confinement-flag.js";
import { loadManagedSettings, setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { chatSandboxPolicy, resolveChatShellConfinement } from "./sandbox-policy.js";
import { createLiveTuiController } from "./tui/live-controller.js";

const NAME = "OMEGA_SHELL_CONFINEMENT";
const roots: string[] = [];
const folder = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-confinement-word-"));
  roots.push(root);
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
  return root;
};
/** Settings of the company on this computer. */
function manage(root: string, settings: object): void {
  const file = path.join(root, "managed.json");
  writeFileSync(file, JSON.stringify(settings));
  setManagedSettingsSystemPathForTests(file);
}
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const provider: ModelProvider = {
  id: "fixture-confinement-word",
  supports: ["text"],
  generate: async () => {
    throw new Error("no model turn was expected");
  },
};
const SAYS =
  'OMEGA_SHELL_CONFINEMENT is set to "requried", which Omega does not know. Use auto, required or off. Until then it counts as required: where this computer cannot confine a command, no command runs.';

/** A line chat that ends at once: what it wrote. */
async function lineChat(root: string): Promise<{ out: string; err: string }> {
  const [out, err]: [string[], string[]] = [[], []];
  const code = await chatCommand(["--model", "fixture", "--session", "word"], {
    stdout: { write: (text: string) => out.push(text) > 0 },
    stderr: { write: (text: string) => err.push(text) > 0 },
    isTty: false,
    provider,
    workspace: root,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: (async function* () {
      yield "/exit";
    })(),
  });
  expect(code).toBe(0);
  return { out: out.join(""), err: err.join("") };
}

/** The lines that the full screen has at its start. */
async function screen(root: string): Promise<string[]> {
  const said: string[] = [];
  const nothing = () => undefined;
  const controller = createLiveTuiController({
    io: { env: process.env, workspace: root, provider },
    args: ["--model", "fixture", "--session", "word", "--no-onboarding"],
    workspaceRoot: root,
  });
  await controller.start({
    onMessage: ({ text }) => said.push(text),
    ...{ onStatus: nothing, onApproval: nothing, onStreamDelta: nothing, onStreamEnd: nothing },
    ...{ onTool: nothing, onThinking: nothing, onModelOptions: nothing, onSocietyTree: nothing },
    ...{ onExit: nothing, onAccessQuestion: nothing },
  });
  await controller.shutdown?.();
  return said;
}

describe("a word in OMEGA_SHELL_CONFINEMENT that names no mode", () => {
  it("keeps the shell closed, wherever the mode is read", () => {
    const root = folder();
    for (const word of ["requried", "requird", "on", "1", "strict", "of", "none"]) {
      expect(resolveChatShellConfinement({ [NAME]: word })).toBe("required");
      vi.stubEnv(NAME, word);
      expect(chatSandboxPolicy(root).confineShell).toBe("required");
    }
    for (const [word, mode] of [
      ["auto", "auto"],
      ["Required", "required"],
      [" OFF ", "off"],
      ["", "auto"],
      ["  ", "auto"],
    ] as const)
      expect(resolveChatShellConfinement({ [NAME]: word })).toBe(mode);
    expect(resolveChatShellConfinement({})).toBe("auto");
  });

  it("is said once on stderr by the line chat, and stdout does not change", async () => {
    const root = folder();
    vi.stubEnv(NAME, "requried");
    const { out, err } = await lineChat(root);
    expect(err.split(SAYS)).toHaveLength(2);
    expect(err).toContain(`omega chat: ${SAYS}`);
    expect(out).not.toContain(NAME);
  });

  it("is said in the full screen, where nobody sees stderr", async () => {
    const root = folder();
    vi.stubEnv(NAME, "requried");
    expect((await screen(root)).filter((text) => text.includes(NAME))).toEqual([SAYS]);
    vi.stubEnv(NAME, "auto");
    expect((await screen(folder())).filter((text) => text.includes(NAME))).toEqual([]);
  });

  it("is not said where it decides nothing: the managed settings do", async () => {
    const root = folder();
    vi.stubEnv(NAME, "requried");
    manage(root, { sandbox: { confineShell: "off" } });
    expect((await lineChat(root)).err).not.toContain(NAME);
  });

  it("closes in the managed settings as well, for the shell and for the network, and names both", async () => {
    const root = folder();
    manage(root, {
      sandbox: { confineShell: "requried", network: "nnoe" },
      permissionProfiles: { careful: { mode: "default", sandboxNetwork: true } },
    });
    const { settings, errors } = loadManagedSettings(process.env);
    expect(settings.sandbox).toEqual({ confineShell: "required", network: "none" });
    expect(settings.permissionProfiles?.careful?.sandboxNetwork).toBe("none");
    expect(errors).toHaveLength(3);
    expect(chatSandboxPolicy(root).confineShell).toBe("required");
    const { err, out } = await lineChat(root);
    for (const text of [err, (await screen(root)).join("\n")]) {
      expect(text).toContain(
        'sandbox.confineShell is set to "requried", which Omega does not know.',
      );
      expect(text).toContain(
        'sandbox.network is set to "nnoe", which Omega does not know. Use full, allowlist or none. Until then it counts as none.',
      );
      expect(text).toContain('permissionProfiles.careful.sandboxNetwork is set to "true"');
      expect(text).toContain(
        "Until then it counts as none. Where this computer cannot hold to that, no command runs. Whoever manages this computer can correct it.",
      );
      expect(text).toContain("managed.json");
    }
    expect(out).not.toContain("requried");
  });

  it("keeps to the hosts that stand beside a network word it does not know", () => {
    const hosts = { egressAllowlist: ["registry.example.com"] };
    manage(folder(), {
      sandbox: { network: "allow-list", ...hosts },
      permissionProfiles: {
        named: { mode: "default", sandboxNetwork: "allow-list", ...hosts },
        empty: { mode: "default", sandboxNetwork: "allow-list", egressAllowlist: [] },
      },
    });
    const { settings, errors } = loadManagedSettings(process.env);
    expect(settings.sandbox).toEqual({ network: "egress", ...hosts });
    expect(settings.permissionProfiles?.named).toMatchObject({
      sandboxNetwork: "egress",
      ...hosts,
    });
    expect(settings.permissionProfiles?.empty).toMatchObject({ sandboxNetwork: "none" });
    expect(errors).toEqual([
      'sandbox.network is set to "allow-list", which Omega does not know. Use full, allowlist or none. Until then it counts as allowlist.',
      'permissionProfiles.named.sandboxNetwork is set to "allow-list", which Omega does not know. Use full, allowlist or none. Until then it counts as allowlist.',
      'permissionProfiles.empty.sandboxNetwork is set to "allow-list", which Omega does not know. Use full, allowlist or none. Until then it counts as none.',
    ]);
  });

  it("takes every word the managed settings knew before, and one that is not there stays open", () => {
    const root = folder();
    for (const [sandbox, read] of [
      [
        { confineShell: "auto", network: "allowlist" },
        { confineShell: "auto", network: "egress" },
      ],
      [
        { confineShell: "off", network: "off" },
        { confineShell: "off", network: "none" },
      ],
      [{ network: "full" }, { network: "full" }],
      [{ confineShell: null }, {}],
    ]) {
      manage(root, { sandbox });
      const { settings, errors } = loadManagedSettings(process.env);
      expect([settings.sandbox, errors]).toEqual([read, []]);
    }
  });

  it.each(["", "  ", "auto", "Required", " OFF "])("says nothing for %j", async (word) => {
    const root = folder();
    vi.stubEnv(NAME, word);
    expect((await lineChat(root)).err).not.toContain(NAME);
  });

  it("stays on one line, whatever the value holds", async () => {
    const root = folder();
    vi.stubEnv(NAME, "re\nquired\u001b[31m");
    expect((await lineChat(root)).err).toContain(
      'OMEGA_SHELL_CONFINEMENT is set to "re?quired?[31m", which',
    );
  });

  it("omega web and omega code-worker say the same, unless --confine-shell decides", () => {
    folder();
    vi.stubEnv(NAME, "requried");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    sayUnknownShellConfinement("web", ["--confine-shell", "off"]);
    expect(stderr).not.toHaveBeenCalled();
    sayUnknownShellConfinement("web", []);
    expect(stderr.mock.calls).toEqual([[`omega web: ${SAYS}\n`]]);
  });
});
