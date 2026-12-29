import { describe, expect, it } from "vitest";
import { chooseAssistantContent } from "./assistant-content.js";
import {
  CHAT_COMMAND_QUIT_COMMANDS,
  CHAT_COMMAND_STOP_COMMANDS,
  isHomeControlCenterCommand,
} from "./commands.js";
import { chatLaunchError, shouldRouteToChatTui, maybeRunChatTui, unknownChatTuiFlags, formatUnknownChatTuiFlagError } from "./tui-routing.js";

describe("chat-command components", () => {
  const stdout = { write: () => true };

  it("chooses the best completed assistant content without duplicating shorter runtime text", () => {
    expect(chooseAssistantContent("streamed", "")).toBe("streamed");
    expect(chooseAssistantContent("", "completed")).toBe("completed");
    expect(chooseAssistantContent("short", "completed final")).toBe("completed final");
    expect(chooseAssistantContent("already complete", "short")).toBe("already complete");
  });

  it("keeps loop command sets reusable outside the main chat loop", () => {
    expect(CHAT_COMMAND_QUIT_COMMANDS.has("/quit")).toBe(true);
    expect(CHAT_COMMAND_QUIT_COMMANDS.has(":q")).toBe(true);
    expect(CHAT_COMMAND_STOP_COMMANDS.has("/stop")).toBe(true);
    expect(CHAT_COMMAND_STOP_COMMANDS.has("/cancel")).toBe(true);
  });

  it("recognizes only bare home control center commands", () => {
    expect(isHomeControlCenterCommand("/home")).toBe(true);
    expect(isHomeControlCenterCommand("  /dashboard  ")).toBe(true);
    expect(isHomeControlCenterCommand("/menu")).toBe(true);
    expect(isHomeControlCenterCommand("/home status")).toBe(false);
    expect(isHomeControlCenterCommand("/unknown")).toBe(false);
  });

  it("routes the premium TUI only for explicit or eligible interactive sessions", () => {
    expect(shouldRouteToChatTui(["--tui", "--json"], { stdout }, false)).toBe(true);
    expect(shouldRouteToChatTui([], { env: { TERM: "xterm-256color" } }, true)).toBe(true);
    expect(shouldRouteToChatTui(["--classic"], {}, true)).toBe(false);
    expect(shouldRouteToChatTui(["--json"], {}, true)).toBe(false);
    expect(shouldRouteToChatTui([], { stdout }, true)).toBe(false);
    expect(shouldRouteToChatTui([], { env: { TERM: "dumb" } }, true)).toBe(false);
    expect(shouldRouteToChatTui([], { env: { TERM: "DUMB" } }, true)).toBe(false);
    expect(shouldRouteToChatTui(["--tui"], { env: { TERM: "dumb" } }, true)).toBe(true);
  });
});

describe("unknown chat launch flags fail closed (QA #6 class, mcp-command's pattern)", () => {
  it("names the typo'd flag and suggests the nearest real one", () => {
    expect(unknownChatTuiFlags(["--moodel", "gpt-5"])).toEqual(["--moodel"]);
    const copy = formatUnknownChatTuiFlagError(["--moodel"]);
    expect(copy).toContain("unknown flag --moodel");
    expect(copy).toContain("did you mean --model?");
    expect(copy).toContain("Supported flags:");
  });

  it("accepts every real launch flag, including --flag=value and value-taking forms", () => {
    expect(unknownChatTuiFlags([
      "--backend", "openai", "--model=gpt-5", "--session", "s1", "--workspace", "/tmp/x",
      "--tui", "--fullscreen", "--demo", "--json", "--classic", "--no-tui",
      "--continue", "--no-learning", "--learning", "off", "--rsi",
      "--dangerously-allow-all-tools", "--yolo", "--full-access", "--plain", "--preaction-deny",
      "--max-turns", "4", "--token-budget", "1000", "--cost-budget-usd", "2", "--max-retries", "3",
      "--onboarding", "--getstarted", "--no-onboarding", "--local", "--in-process",
      "--trust-directory", "trusted", "--forge-tools", "--no-forge-tools", "--forge-governed",
      "--no-forge-governed", "--forged-tool-store", "/tmp/fts",
      "--workspace-server", "https://w.example", "--workspace-agent", "a1", "--workspace-mode", "society",
      "--society-auto", "--no-society-auto", "--no-society-roster-seed", "--no-sleep-inhibitor",
      "--browser-approve", "--allow-metered-failover", "--memory-store", "/tmp/m", "--session-store", "/tmp/s",
      "--project", "p1", "--workspace-id", "w1", "--help",
    ])).toEqual([]);
  });

  it("accepts the society flags chat reads, and the --spend-* flags the spend guard refuses after it", () => {
    // The TUI simulation harness passes --brain-dir (bench/harnesses/tui-real-simulation/pty-harness/run-probe.mjs).
    // The --spend-* flags pass this check so chat/spend-cap-guard.ts can refuse them with its own message.
    expect(unknownChatTuiFlags([
      "--solo", "--brain-dir", "/tmp/brain", "--lean", "--organs", "flagship", "--spend-warn",
      "--spend-max-usd", "5", "--spend-default-ceiling", "10", "--spend-max-tokens", "100000",
    ])).toEqual([]);
  });

  it("does not accept the flags only omega code-worker reads (chat-command/launch-flag-truth.test.ts runs them)", () => {
    const codeWorkerOnly = [
      "--model-retries", "--tool-timeout-ms", "--max-stdout-chars", "--max-stderr-chars",
      "--context-compact-fraction", "--context-compaction-input-chars", "--context-compaction-keep-recent",
      "--context-engage-min-tokens", "--context-max-fresh-starts", "--context-stall-turns",
      "--context-stuck-repeats", "--context-window-max",
      "--alpha-parity", "--minimal", "--deep-ports", "--context-compaction", "--no-model-retry", "--no-command-approval",
      // Chat accepted these and read none of them (code-worker-chat-runtime.ts and code-worker-command.ts do).
      "--executed-verify", "--inherit-env", "--save-interactive-session",
    ];
    expect(unknownChatTuiFlags(codeWorkerOnly)).toEqual(codeWorkerOnly);
    expect(unknownChatTuiFlags(["--tui-sim-tool-fixture", "/tmp/f.json"])).toEqual(["--tui-sim-tool-fixture"]);
    expect(unknownChatTuiFlags(["--tui-sim-tool-fixture", "/tmp/f.json"], { OMEGA_TUI_SIM: "1" })).toEqual([]);
  });

  it("a value flag followed by another flag does NOT swallow that flag's validation", () => {
    expect(unknownChatTuiFlags(["--model", "--bogus"])).toEqual(["--bogus"]);
  });

  it.each([["--message", "omega chat \"<message>\""], ["--output-format", "--json"], ["--resume", "--continue"], ["--base-url", "--backend gateway"]])("names omega chat's own way for %s", (flag, way) => {
    expect(formatUnknownChatTuiFlagError([flag]).split("\n")[1]).toContain(way);
  });

  it("excludes rejected --spend-* flags from Supported flags while retaining --cost-budget-usd", () => {
    const text = formatUnknownChatTuiFlagError(["--unknown-budget"]);
    expect(text).toContain("--cost-budget-usd");
    expect(text).not.toContain("--spend-");
  });

  it("refuses an explicit TUI launch when no terminal is on standard input", async () => {
    let err = "";
    const code = await maybeRunChatTui(["--tui"], {
      isTty: true,
      stdinIsTty: false,
      stdout: { isTTY: false, write: () => true },
      stderr: { write: (value: string) => { err += value; return true; } },
    });
    expect(code).toBe(1);
    expect(err).toContain("--tui needs an interactive terminal");
  });

  it("refuses --tui beside a flag for the plain chat, and names both", () => {
    for (const plain of ["--no-tui", "--classic"]) {
      const refusal = chatLaunchError(["--tui", plain]);
      expect(refusal).toMatchObject({ exitCode: 2 });
      expect(refusal!.message).toContain(`--tui opens the full screen and ${plain} the plain chat`);
      const json = chatLaunchError(["--tui", plain, "--json"]);
      expect(json).toMatchObject({ exitCode: 2, stdout: true });
      expect(JSON.parse(json!.message)).toMatchObject({ ok: false });
      expect(chatLaunchError([plain])).toBeUndefined();
    }
  });

  it("maybeRunChatTui refuses to launch and exits 1 on an unknown flag", async () => {
    let out = "";
    const io = { stdout: { write: (value: string) => { out += value; return true; } } };
    // shouldRouteToChatTui requires an interactive stdin for the default route; force it with --tui.
    const code = await maybeRunChatTui(["--tui", "--moodel", "gpt-5"], io);
    expect(code).toBe(1);
    expect(out).toContain("unknown flag --moodel");
    expect(out).toContain("did you mean --model?");
  });

  it("does not suggest an unrelated --rsi flag for --lsp", () => {
    const copy = formatUnknownChatTuiFlagError(["--lsp"]);
    expect(copy).toContain("unknown flag --lsp");
    expect(copy).not.toContain("did you mean --rsi?");
  });
});
