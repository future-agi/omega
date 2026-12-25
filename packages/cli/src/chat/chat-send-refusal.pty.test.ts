import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatSendCommand } from "./operator-send.js";
import { liveSessionsDir } from "./live-sessions.js";

/**
 * The real `omega chat --session-messaging` from this source tree (tsx) in a pseudo-terminal, with the offline echo
 * model. A link puts its message folder in the project, where its own commands can write on every host, so it takes no
 * prompt and no message from outside: this is the way from the sandbox of the running chat to the one who sends.
 */

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "discovery_pty.py");
const CHAT = [
  process.execPath,
  "--import",
  pathToFileURL(createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx")).href,
  path.join(CLI_ROOT, "src", "index.ts"),
  "chat",
  "--backend",
  "echo",
  "--trust-directory",
  "trusted",
  "--no-onboarding",
  "--session-messaging",
];
const REASON = /^this (?:chat's folder holds|host gives the shell no isolation)/;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Entry {
  readonly sessionId: string;
  readonly messagingRefused?: string;
}

/** Open the chat, call `during` with its entry once that says why it takes no message, and close the chat. */
async function withChat(
  flags: readonly string[],
  ready: string,
  during: (entry: Entry, env: Record<string, string>) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync("/tmp/omega-refusal-"); // short: a socket's path has little room
  roots.push(root);
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  for (const dir of [path.join(work, "inbox"), path.join(home, ".omega"), path.join(root, "brain")])
    mkdirSync(dir, { recursive: true });
  symlinkSync(path.join(work, "inbox"), path.join(home, ".omega", "live-session-messages"));
  const env: Record<string, string> = {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_OFFLINE: "1",
    OLLAMA_HOST: "127.0.0.1:9",
    FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
  };
  const steps = [
    ["wait", ready, 150],
    ["quiet", 6, 40],
  ];
  const spec = { argv: [...CHAT, ...flags], cwd: work, env, cols: 100, rows: 30, steps };
  const child = spawn("python3", ["-I", DRIVER, JSON.stringify(spec)], { stdio: "ignore" });
  const ended = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    const dir = liveSessionsDir(env);
    const entry = await vi.waitFor(
      () => {
        const name = readdirSync(dir).find((file) => file.endsWith(".json"));
        const read = JSON.parse(readFileSync(path.join(dir, name!), "utf8")) as Entry;
        expect(read.messagingRefused).toMatch(REASON);
        return read;
      },
      { timeout: 150_000, interval: 100 },
    );
    await during(entry, env);
  } finally {
    await ended;
  }
}

describe("a running chat whose own commands could send it a prompt", () => {
  it("says so in full screen, for a message and for a prompt", async () => {
    await withChat([], "type a task, or /help", async (entry, env) => {
      let err = "";
      const io = {
        env,
        stdout: { write: () => true },
        stderr: { write: (t: string) => (err += t) },
      };
      expect(await chatSendCommand(["--session", entry.sessionId, "hello"], io)).not.toBe(0);
      expect(err).toContain(entry.messagingRefused);
    });
  }, 300_000);

  it("says so in line mode, for a message", async () => {
    await withChat(["--no-tui"], "What do you want to build?", async () => undefined);
  }, 300_000);
});
