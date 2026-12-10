import { describe, expect, it } from "vitest";
import type { ChatCommandPaletteRecord } from "./command-palette.js";
import { CHAT_ACTIVE_TURN_RECOVERY_COMMANDS, resolveActiveTurnInputLine } from "./active-turn-input.js";

const records: readonly ChatCommandPaletteRecord[] = [
  record("/status", "command-only", ["/session-status"]),
  record("/activity", "command-only"),
  record("/now", "command-only"),
  record("/queue", "command-only"),
  record("/tasks", "command-only"),
  record("/code", "model-turn"),
  record("/background", "model-workflow")
];

describe("active turn input routing", () => {
  it("consumes stop commands and marks the active turn interrupted", () => {
    expect(resolveActiveTurnInputLine("/cancel", records)).toEqual({
      disposition: "consume",
      interrupt: true,
      token: "/cancel",
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
      notice: "active turn interrupted by /cancel; current request aborted and command was not queued"
    });
    expect(resolveActiveTurnInputLine("/stop now", records, {
      stopCommands: new Set(["/stop"])
    })).toMatchObject({
      disposition: "queue",
      interrupt: false,
      token: "/stop"
    });
  });

  it("runs safe inspect commands immediately when the active turn supports live inspect", () => {
    expect(resolveActiveTurnInputLine("/status --json", records, {
      immediateInspectCommands: true
    })).toEqual({
      disposition: "consume",
      interrupt: false,
      immediateCommand: true,
      token: "/status",
      turnEffect: "command-only",
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
      notice: "running live inspect during active turn: /status --json"
    });
    expect(resolveActiveTurnInputLine("/queue --json", records, {
      immediateInspectCommands: true
    })).toMatchObject({
      disposition: "consume",
      immediateCommand: true,
      token: "/queue"
    });
    expect(resolveActiveTurnInputLine("/queue clear", records, {
      immediateInspectCommands: true
    })).toMatchObject({
      disposition: "consume",
      afterTurnCommand: true,
      token: "/queue"
    });
  });

  it("queues command-only slash commands with visible command metadata", () => {
    expect(resolveActiveTurnInputLine("/status --json", records)).toEqual({
      disposition: "consume",
      interrupt: false,
      afterTurnCommand: true,
      token: "/status",
      turnEffect: "command-only",
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
      notice: "queued command-only slash after active turn: /status --json"
    });
    expect(resolveActiveTurnInputLine("/session-status", records)).toMatchObject({
      disposition: "consume",
      afterTurnCommand: true,
      token: "/session-status",
      turnEffect: "command-only"
    });
  });

  it("keeps model-backed slash inputs and plain text queued as future turns", () => {
    expect(resolveActiveTurnInputLine("/code fix parser", records)).toMatchObject({
      disposition: "queue",
      interrupt: false,
      token: "/code",
      turnEffect: "model-turn"
    });
    expect(resolveActiveTurnInputLine("/background researcher inspect docs", records)).toMatchObject({
      disposition: "queue",
      interrupt: false,
      token: "/background",
      turnEffect: "model-workflow"
    });
    expect(resolveActiveTurnInputLine("next prompt", records)).toEqual({
      disposition: "queue",
      interrupt: false,
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
      notice: "queued next-turn prompt after active turn: next prompt"
    });
  });

  it("exposes deterministic active-turn recovery commands for queued or interrupted input", () => {
    expect(resolveActiveTurnInputLine("/activity --json", records).recoveryCommands).toEqual([
      "/activity --json",
      "/now --json",
      "/queue --json",
      "/retry --json",
      "/stop",
      "/cancel"
    ]);
    expect(resolveActiveTurnInputLine("", records).recoveryCommands).toBeUndefined();
  });
});

function record(
  name: string,
  turnEffect: ChatCommandPaletteRecord["turnEffect"],
  aliases: readonly string[] = []
): ChatCommandPaletteRecord {
  return {
    name,
    aliases,
    summary: name,
    usage: name,
    acceptsArgs: true,
    source: "builtin",
    category: "core",
    categoryLabel: "Core",
    turnEffect,
    effectLabel: turnEffect,
    safetyLabel: turnEffect,
    learning: {
      name,
      summary: name,
      badges: [],
      coach: {
        goal: name,
        action: `select ${name}`,
        usage: name
      },
      rows: [{ label: "type", value: name }]
    }
  };
}
