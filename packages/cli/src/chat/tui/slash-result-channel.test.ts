import { describe, expect, it } from "vitest";
import { formatSlashResultElsewhereReceipt, slashSilentReceiptFor } from "./slash-result-channel.js";
import { formatSlashCommandSilentReceipt } from "./slash-failure-copy.js";
import { createBackgroundLaneSlashCommands } from "../background-lane-surface.js";

const CHANNEL = { surface: "the background task list", inspect: "/tasks" } as const;

describe("formatSlashResultElsewhereReceipt", () => {
  it("names the command, the surface and the way to look", () => {
    const text = formatSlashResultElsewhereReceipt("/background researcher Reply BACKGROUND", CHANNEL);
    expect(text).toContain("/background ran");
    expect(text).toContain("the background task list");
    expect(text).toContain("/tasks");
  });

  it("claims no outcome — not started, not finished, not succeeded", () => {
    const text = formatSlashResultElsewhereReceipt("/background x", CHANNEL).toLowerCase();
    for (const claim of ["started", "finished", "succeeded", "no output", "produced no output"]) {
      expect(text).not.toContain(claim);
    }
  });

  it("never carries the no-output error code the contradiction came from", () => {
    expect(formatSlashResultElsewhereReceipt("/background x", CHANNEL)).not.toContain("TUI-COMMAND-002");
  });
});

describe("slashSilentReceiptFor", () => {
  it("keeps the no-output notice for a command that declared nothing", () => {
    const text = slashSilentReceiptFor("/status", undefined, formatSlashCommandSilentReceipt);
    expect(text).toContain("TUI-COMMAND-002");
    expect(text).toContain("produced no output");
  });

  it("points at the declared surface instead", () => {
    const text = slashSilentReceiptFor("/background x", CHANNEL, formatSlashCommandSilentReceipt);
    expect(text).not.toContain("TUI-COMMAND-002");
    expect(text).toContain("/tasks");
  });
});

describe("/background declares its result channel", () => {
  // The registry metadata is the whole mechanism — assert it on the real command list, so a future
  // edit that drops the declaration re-opens QA-0067 in this test rather than in a terminal.
  it("carries a channel naming /tasks", () => {
    const commands = createBackgroundLaneSlashCommands({
      io: { stdout: { write: () => true } },
      json: false,
      startBackgroundTask: async () => {},
      waitForRunningBackgroundTasks: async () => {},
      getBackgroundTasks: () => [],
    } as never);
    const background = commands.find((command) => command.name === "/background");
    expect(background?.resultChannel).toEqual({ surface: "the background task list", inspect: "/tasks" });
  });

  it("leaves /tasks itself reporting through the command io", () => {
    const commands = createBackgroundLaneSlashCommands({
      io: { stdout: { write: () => true } },
      json: false,
      startBackgroundTask: async () => {},
      waitForRunningBackgroundTasks: async () => {},
      getBackgroundTasks: () => [],
    } as never);
    expect(commands.find((command) => command.name === "/tasks")?.resultChannel).toBeUndefined();
  });
});
