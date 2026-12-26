import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { writeUnknownShellConfinement } from "../shell-confinement-flag.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { useOwnOmegaHome } from "./own-omega-home.test-helper.js";

useOwnOmegaHome();

const roots: string[] = [];
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const provider: ModelProvider = {
  id: "fixture-confinement-word",
  supports: ["text"],
  generate: async () => {
    throw new Error("no model turn was expected");
  },
};

/** A piped line-mode chat that exits at once, with `word` in OMEGA_SHELL_CONFINEMENT: what it wrote. */
async function launch(word: string, managed?: object): Promise<{ out: string; err: string }> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-confinement-word-"));
  roots.push(root);
  vi.stubEnv("OMEGA_SHELL_CONFINEMENT", word);
  if (managed !== undefined) {
    const file = path.join(root, "managed.json");
    writeFileSync(file, JSON.stringify(managed));
    setManagedSettingsSystemPathForTests(file);
  }
  const out: string[] = [];
  const err: string[] = [];
  const code = await chatCommand(["--model", "fixture", "--session", "confinement-word"], {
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

const AUTO =
  'OMEGA_SHELL_CONFINEMENT="requried" is not one of auto, required or off, so auto is used: commands are confined only where this computer can do it. Correct the word, or unset the variable.\n';

describe("a word in OMEGA_SHELL_CONFINEMENT that names no mode", () => {
  it("is named once on stderr with the allowed words and the mode in force, and stdout does not change", async () => {
    const typo = await launch("requried");
    expect(typo.err.split(AUTO)).toHaveLength(2);
    expect(typo.err).toContain(`omega chat: ${AUTO}`);
    expect(typo.out).not.toContain("OMEGA_SHELL_CONFINEMENT");
  });

  it("names the managed mode where the managed settings decide", async () => {
    const { err } = await launch("requried", { sandbox: { confineShell: "required" } });
    expect(err).toContain(
      "is not one of auto, required or off, so required is used. Correct the word",
    );
  });

  it.each(["", "  ", "auto", "Required", " OFF "])("says nothing for %j", async (word) => {
    expect((await launch(word)).err).not.toContain("OMEGA_SHELL_CONFINEMENT");
  });

  it("stays on one line, whatever the value holds", async () => {
    const { err } = await launch("re\nquired\u001b[31m");
    expect(err).toContain('OMEGA_SHELL_CONFINEMENT="re?quired?[31m" is not one of');
  });

  it("omega web and omega code-worker say the same, unless --confine-shell decides", () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "requried");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    writeUnknownShellConfinement("web", ["--confine-shell", "off"]);
    expect(stderr).not.toHaveBeenCalled();
    writeUnknownShellConfinement("web", []);
    expect(stderr.mock.calls).toEqual([[`omega web: ${AUTO}`]]);
    expect(() => writeUnknownShellConfinement("web", ["--confine-shell", "requird"])).toThrow(
      "--confine-shell takes auto, required or off",
    );
  });
});
