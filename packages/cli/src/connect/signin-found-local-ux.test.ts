import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loginCommand } from "../auth-command.js";
import { reusableLoginDetectedNotice } from "../chat/reusable-login.js";
import { providersCommand } from "../providers/providers-command.js";
import { setupCommand } from "../setup-command.js";
import { runFastAuthStatus } from "../startup-fast-path.js";
import { OmegaConnectStore } from "./store.js";

describe("omega setup and omega login found-on-this-computer sign-in prompt (TTY only)", () => {
  it("omega setup announces a found Codex sign-in on a terminal, keeps bare Enter safe, and leaves non-TTY/--json unchanged", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-setup-found-"));
    try {
      const codexDir = path.join(home, ".codex");
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        path.join(codexDir, "auth.json"),
        JSON.stringify({ tokens: { access_token: "codex-tok-1234567890" } }),
        "utf8",
      );
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: codexDir,
        PATH: "",
      };

      // Non-TTY stays byte-for-byte identical to 1.9.0 (does not mention found sign-in).
      const pipeOut: string[] = [];
      const pipeCode = await setupCommand([], {
        stdout: { write: (s: string) => (pipeOut.push(s), true) },
        stderr: { write: () => true },
        env,
        store: new OmegaConnectStore({ dir: path.join(home, "store-pipe") }),
        isTty: false,
      });
      expect(pipeCode).toBe(0);
      expect(pipeOut.join("")).not.toContain("Found on this computer");

      // TTY announces the found Codex sign-in first, and bare Enter still skips (1.9.0 safe).
      const ttyOut: string[] = [];
      const ttyStore = new OmegaConnectStore({ dir: path.join(home, "store-tty") });
      const ttyCode = await setupCommand([], {
        stdout: { write: (s: string) => (ttyOut.push(s), true) },
        stderr: { write: () => true },
        env,
        store: ttyStore,
        isTty: true,
        prompt: async () => "",
      });
      expect(ttyCode).toBe(0);
      expect(ttyOut.join("")).toContain(
        'Found on this computer: ChatGPT (Codex) sign-in. Type "reuse" to use it (or press Enter to skip).',
      );
      expect(ttyOut.join("")).toContain("Skipped.");
      expect((await ttyStore.load()).credentials.openai).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("omega login announces a found Codex sign-in on a terminal", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-login-found-"));
    try {
      const codexDir = path.join(home, ".codex");
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        path.join(codexDir, "auth.json"),
        JSON.stringify({ tokens: { access_token: "codex-tok-1234567890" } }),
        "utf8",
      );
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: codexDir,
        PATH: "",
      };

      const out: string[] = [];
      const loginStore = new OmegaConnectStore({ dir: path.join(home, "store-login") });
      const code = await loginCommand([], {
        stdout: { write: (s: string) => (out.push(s), true) },
        stderr: { write: () => true },
        env,
        store: loginStore,
        isTty: true,
        prompt: async () => "",
      });
      expect(code).toBe(0);
      expect(out.join("")).toContain(
        'Found on this computer: ChatGPT (Codex) sign-in. Choose 0 or type "reuse" to use it.',
      );
      expect(out.join("")).toContain("No choice made; nothing changed.");
      expect((await loginStore.load()).credentials.openai).toBeUndefined();
      expect(
        reusableLoginDetectedNotice({ vendor: "claude-code", source: "binary-unchecked" }),
      ).toBe("Detected Claude Code CLI (sign-in not checked yet)");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("omega auth status and omega provider list report found, not used yet for a local Codex sign-in (keeping --json unchanged)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-status-found-"));
    try {
      const codexDir = path.join(home, ".codex");
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        path.join(codexDir, "auth.json"),
        JSON.stringify({ tokens: { access_token: "codex-tok-1234567890" } }),
        "utf8",
      );
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: codexDir,
        PATH: "",
      };

      const fastOut: string[] = [];
      expect(
        runFastAuthStatus([], {
          stdout: { write: (s: string) => (fastOut.push(s), true) },
          stderr: { write: () => true },
          env,
          homeDir: home,
        }),
      ).toBe(0);
      expect(fastOut.join("")).toContain("found, not used yet: ChatGPT (Codex)");

      const fastJson: string[] = [];
      expect(
        runFastAuthStatus(["--json"], {
          stdout: { write: (s: string) => (fastJson.push(s), true) },
          stderr: { write: () => true },
          env,
          homeDir: home,
        }),
      ).toBe(0);
      expect(fastJson.join("")).not.toContain("found, not used yet");

      const provOut: string[] = [];
      expect(
        await providersCommand(["list"], {
          env,
          stdout: { write: (s: string) => (provOut.push(s), true) },
          stderr: { write: () => true },
        }),
      ).toBe(0);
      expect(provOut.join("")).toContain("found, not used yet: ChatGPT (Codex)");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
