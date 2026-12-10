/**
 * OT-FIX-TUI-2 (options truth, section 15): line mode has no vim editing, so its `/vim`, `/keymap`,
 * `/config vim=` and `/config keymap=` setters used to record a preference that only `/status` and the
 * status line ever read. They now refuse with a named error that says what honours vim keys (the
 * full-screen terminal's `/vim`, and `terminalPreferences.vimMode` in the chat config), and change
 * nothing. Bare `/vim` and `/keymap` still show the preference and say the full-screen terminal uses
 * it. `/login`'s line-mode row says it prints the login commands.
 *
 * Driven through the real `omega chat` line-mode loop (`chatCommand`) with scripted input, a fresh
 * HOME, OMEGA_HOME and OMEGA_BRAIN_DIR, and a provider that counts model calls (none may happen).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "@omega/core";
import { chatCommand } from "../chat-command.js";

class CountingProvider implements ModelProvider {
  readonly id = "fixture-capture";
  readonly supports = ["text"] as const;
  calls = 0;
  async generate(_request: ModelRequest): Promise<{ content: string }> {
    this.calls += 1;
    return { content: "ok" };
  }
  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.calls += 1;
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

let root: string;
let workspace: string;
let omegaHome: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-ot-tui-2-line-"));
  workspace = path.join(root, "ws");
  omegaHome = path.join(root, "omega-home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(omegaHome, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function runLineMode(lines: readonly string[]): Promise<{ text: string; records: Record<string, unknown>[]; calls: number }> {
  const buffer: string[] = [];
  const provider = new CountingProvider();
  await chatCommand(["--model", "fixture-capture", "--session", "ot-tui-2-line"], {
    stdout: { write: (value: string) => (buffer.push(value), true) },
    isTty: false,
    env: {
      HOME: path.join(root, "home"),
      OMEGA_HOME: omegaHome,
      OMEGA_BRAIN_DIR: path.join(root, "brain")
    } as NodeJS.ProcessEnv,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: scriptedLines([...lines, "/exit"])
  });
  const text = buffer.join("");
  const records = text
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { text, records, calls: provider.calls };
}

type Json = Record<string, unknown>;
const field = (record: Json | undefined, key: string): Json | undefined => record?.[key] as Json | undefined;

describe("line-mode /vim and /keymap refuse to set what line mode cannot do", () => {
  it("/vim on is refused with a named error naming the full-screen /vim and the config key; nothing changes", async () => {
    const { records, calls } = await runLineMode(["/vim on --json", "/vim --json"]);
    const error = field(records[0], "commandError");
    expect(error?.reason).toBe("full-screen-terminal-only");
    expect(error?.token).toBe("/vim");
    expect(error?.changed).toBe(false);
    expect(error?.honouredBy).toEqual({ fullScreenTerminal: "/vim on|off", config: "terminalPreferences.vimMode" });
    const after = field(records[1], "vim");
    expect(after?.vimMode).toBe(false);
    expect(after?.keymap).toBe("default");
    expect(calls).toBe(0);
  }, 60_000);

  it("/keymap vim is refused the same way; /keymap still reads the preference", async () => {
    const { records } = await runLineMode(["/keymap vim --json", "/keymap --json"]);
    const error = field(records[0], "commandError");
    expect(error?.reason).toBe("full-screen-terminal-only");
    expect(error?.token).toBe("/keymap");
    expect(error?.honouredBy).toEqual({ fullScreenTerminal: "/keymap vim|default", config: "terminalPreferences.keymap" });
    const read = field(records[1], "keymap");
    expect(read?.keymap).toBe("default");
    expect(read?.appliesTo).toBe("full-screen-terminal");
  }, 60_000);

  it("the human refusal says line mode has no vim editing and where vim keys are", async () => {
    const { text } = await runLineMode(["/vim on"]);
    expect(text).toContain("Command not run: /vim on — line mode has no vim editing.");
    expect(text).toContain("/vim on in the full-screen terminal");
    expect(text).toContain("terminalPreferences.vimMode");
    expect(text).toContain("Nothing was changed.");
    expect(text).not.toContain("vim: vimMode=on");
  }, 60_000);

  it("a bare /vim shows the preference and does not toggle it", async () => {
    const { records } = await runLineMode(["/vim", "/vim --json"]);
    const read = field(records[0], "vim");
    expect(read?.vimMode).toBe(false);
    expect(read?.appliesTo).toBe("full-screen-terminal");
  }, 60_000);

  it("the config's terminalPreferences.vimMode is what /vim reports", async () => {
    writeFileSync(path.join(omegaHome, "config.json"), JSON.stringify({ terminalPreferences: { vimMode: true } }));
    const { records } = await runLineMode(["/vim --json", "/keymap --json"]);
    expect(field(records[0], "vim")?.vimMode).toBe(true);
    expect(field(records[1], "keymap")?.keymap).toBe("vim");
  }, 60_000);
});

describe("line-mode /config vim= and keymap= refuse; the other keys still apply", () => {
  it("/config vim=on and /config keymap=vim are refused with the named error", async () => {
    const { records } = await runLineMode(["/config vim=on --json", "/settings keymap=vim --json", "/vim --json"]);
    expect(field(records[0], "commandError")?.reason).toBe("full-screen-terminal-only");
    expect(field(records[0], "commandError")?.token).toBe("/config");
    expect(field(records[1], "commandError")?.reason).toBe("full-screen-terminal-only");
    expect(field(records[1], "commandError")?.token).toBe("/settings");
    expect(field(records[2], "vim")?.vimMode).toBe(false);
  }, 60_000);

  it("a refused key in a list changes nothing, not even the keys before it", async () => {
    const { records } = await runLineMode(["/config theme=plain vim=on --json", "/theme --json"]);
    expect(field(records[0], "commandError")?.reason).toBe("full-screen-terminal-only");
    expect(field(records[1], "theme")?.theme).toBe("auto");
  }, 60_000);

  it("control: /config theme=plain statusline=false still applies and no longer lists vim or keymap as settable", async () => {
    const { records } = await runLineMode(["/config theme=plain statusline=false --json", "/config --help --json"]);
    const set = field(records[0], "configSet");
    expect(set?.ok).toBe(true);
    expect(set?.applied).toEqual({ theme: "plain", statusline: false });
    const settable = field(records[1], "configHelp")?.settable as string[];
    expect(settable).toContain("theme");
    expect(settable).not.toContain("vim");
    expect(settable).not.toContain("keymap");
  }, 60_000);
});

describe("line-mode command rows say what the commands do", () => {
  it("/login, /keymap and /vim rows name what happens in line mode", async () => {
    const { records } = await runLineMode(["/commands --all --json"]);
    const rows = (field(records[0], "commands")?.rows ?? []) as { name: string; summary: string }[];
    const summary = (name: string) => rows.find((row) => row.name === name)?.summary ?? "";
    expect(summary("/login")).toContain("prints the omega login commands");
    expect(summary("/login")).toContain("full-screen terminal opens the sign-in menu");
    expect(summary("/keymap")).toContain("line mode has no vim editing");
    expect(summary("/vim")).toContain("line mode has no vim editing");
  }, 60_000);

  it("control: /login prints the login commands and changes no credential", async () => {
    const { records } = await runLineMode(["/login --json"]);
    const auth = records.find((record) => record.auth !== undefined)?.auth as Json | undefined;
    expect(field(auth, "commands")?.login).toBe("omega login");
    expect(field(auth, "boundary")?.chatMutatesCredentials).toBe(false);
  }, 60_000);
});
