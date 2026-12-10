import { describe, expect, it } from "vitest";
import {
  CHAT_HOME_SHORTCUTS,
  CHAT_HOME_RELEASE_V1_SHORTCUT_ORDER,
  prioritizeChatHomeShortcuts,
  resolveChatHomeShortcut
} from "./home-shortcuts.js";

describe("chat home shortcuts", () => {
  it("maps first-run numeric choices to native chat commands", () => {
    expect(CHAT_HOME_SHORTCUTS).toEqual([
      { key: "0", aliases: ["now", "status", "today", "next-step", "cockpit", "state", "n"], label: "Now / status", command: "/now --json" },
      { key: "1", aliases: ["instructions", "instruction", "setup", "onboarding", "onboard", "first-run", "start", "start-here", "guide", "q"], label: "Instructions", command: "/instructions --json" },
      { key: "2", aliases: ["handoff", "share", "copy", "context", "c"], label: "Handoff", command: "/copy-context --json" },
      { key: "3", aliases: ["wizard", "guided", "configure", "config", "s"], label: "Guided setup", command: "/setup wizard" },
      { key: "4", aliases: ["verify", "release", "readiness", "checklist", "ship", "proof", "r"], label: "Release readiness", command: "/release checklist --json" },
      { key: "5", aliases: ["quickstart", "commands", "command", "palette", "inventory", "help", "search", "find", "h", "?"], label: "Commands / help", command: "/quickstart" },
      { key: "6", aliases: ["summary", "recap", "session", "handover", "handover-note"], label: "Session recap", command: "/summary --json" },
      { key: "7", aliases: ["actions", "shortcuts", "after-turn", "next", "next-actions", "a"], label: "Actions", command: "/actions --json" }
    ]);
    expect(resolveChatHomeShortcut(" 0 ")).toBe("/now --json");
    expect(resolveChatHomeShortcut("now")).toBe("/now --json");
    expect(resolveChatHomeShortcut("status")).toBe("/now --json");
    expect(resolveChatHomeShortcut("today")).toBe("/now --json");
    expect(resolveChatHomeShortcut("next-step")).toBe("/now --json");
    expect(resolveChatHomeShortcut("1")).toBe("/instructions --json");
    expect(resolveChatHomeShortcut("instructions")).toBe("/instructions --json");
    expect(resolveChatHomeShortcut("onboarding")).toBe("/instructions --json");
    expect(resolveChatHomeShortcut("first-run")).toBe("/instructions --json");
    expect(resolveChatHomeShortcut("guide")).toBe("/instructions --json");
    expect(resolveChatHomeShortcut(" 2 ")).toBe("/copy-context --json");
    expect(resolveChatHomeShortcut("handoff")).toBe("/copy-context --json");
    expect(resolveChatHomeShortcut("share")).toBe("/copy-context --json");
    expect(resolveChatHomeShortcut("connect")).toBeUndefined();
    expect(resolveChatHomeShortcut("messaging")).toBeUndefined();
    expect(resolveChatHomeShortcut("3")).toBe("/setup wizard");
    expect(resolveChatHomeShortcut("wizard")).toBe("/setup wizard");
    expect(resolveChatHomeShortcut("guided")).toBe("/setup wizard");
    expect(resolveChatHomeShortcut("4")).toBe("/release checklist --json");
    expect(resolveChatHomeShortcut("release")).toBe("/release checklist --json");
    expect(resolveChatHomeShortcut("readiness")).toBe("/release checklist --json");
    expect(resolveChatHomeShortcut("checklist")).toBe("/release checklist --json");
    expect(resolveChatHomeShortcut("5")).toBe("/quickstart");
    expect(resolveChatHomeShortcut("quickstart")).toBe("/quickstart");
    expect(resolveChatHomeShortcut("commands")).toBe("/quickstart");
    expect(resolveChatHomeShortcut("HELP")).toBe("/quickstart");
    expect(resolveChatHomeShortcut("?")).toBe("/quickstart");
    expect(resolveChatHomeShortcut("6")).toBe("/summary --json");
    expect(resolveChatHomeShortcut("summary")).toBe("/summary --json");
    expect(resolveChatHomeShortcut("recap")).toBe("/summary --json");
    expect(resolveChatHomeShortcut("7")).toBe("/actions --json");
    expect(resolveChatHomeShortcut("actions")).toBe("/actions --json");
    expect(resolveChatHomeShortcut("after-turn")).toBe("/actions --json");
    expect(resolveChatHomeShortcut(" slack ")).toBeUndefined();
    expect(resolveChatHomeShortcut("connect later")).toBeUndefined();
    expect(resolveChatHomeShortcut("home")).toBeUndefined();
  });

  it("provides a release-v1 priority view without changing shortcut resolution keys", () => {
    expect(CHAT_HOME_RELEASE_V1_SHORTCUT_ORDER).toEqual(["1", "0", "2", "4", "7", "5", "3", "6"]);
    expect(prioritizeChatHomeShortcuts().map((shortcut) => `${shortcut.key}:${shortcut.label}`)).toEqual([
      "1:Instructions",
      "0:Now / status",
      "2:Handoff",
      "4:Release readiness",
      "7:Actions",
      "5:Commands / help",
      "3:Guided setup",
      "6:Session recap"
    ]);
    expect(resolveChatHomeShortcut("0")).toBe("/now --json");
    expect(resolveChatHomeShortcut("1")).toBe("/instructions --json");
    expect(resolveChatHomeShortcut("7")).toBe("/actions --json");
  });
});
