import { describe, expect, it } from "vitest";
import { chatHelpText } from "../help-text.js";
import {
  applyChatApexSetting,
  handleChatApexSlashCommand,
  isChatApexEnabled,
} from "../operator-apex.js";
import { statusApexTag } from "./components/StatusBar.js";
import { slashArgChoices } from "./slash-args.js";

describe("Omega-Apex CLI help, /apex slash command, and StatusBar chip", () => {
  it("documents --apex and --tool-surface in omega chat --help", () => {
    const help = chatHelpText();
    expect(help).toContain("--apex");
    expect(help).toContain("--tool-surface");
  });

  it("toggles Apex mode on, off, and status via /apex without leaking state", () => {
    const env: Record<string, string | undefined> = {};
    expect(isChatApexEnabled(env)).toBe(false);

    const statusOff = handleChatApexSlashCommand("/apex status", env);
    expect(statusOff.handled).toBe(true);
    expect(statusOff.enabled).toBe(false);
    expect(statusOff.text).toContain("OFF");

    const on = handleChatApexSlashCommand("/apex on", env);
    expect(on.handled).toBe(true);
    expect(on.enabled).toBe(true);
    expect(isChatApexEnabled(env)).toBe(true);
    expect(env["OMEGA_CHAT_TOOL_SURFACE"]).toBe("apex");
    expect(env["OMEGA_APEX_FALSIFIER"]).toBe("1");
    expect(env["OMEGA_PREMATURE_STOP_GUARD"]).toBe("1");

    const jsonStatus = handleChatApexSlashCommand("/apex status --json", env);
    expect(jsonStatus.handled).toBe(true);
    expect(JSON.parse(jsonStatus.text)).toEqual({ ok: true, apex: true, surface: "apex" });

    const off = handleChatApexSlashCommand("/apex off", env);
    expect(off.handled).toBe(true);
    expect(off.enabled).toBe(false);
    expect(isChatApexEnabled(env)).toBe(false);
    expect(env["OMEGA_APEX_FALSIFIER"]).toBe("0");

    const bad = handleChatApexSlashCommand("/apex invalid", env);
    expect(bad.handled).toBe(true);
    expect(bad.json?.ok).toBe(false);
    expect(bad.text).toContain("Usage: /apex [on|off|status]");

    const unrelated = handleChatApexSlashCommand("/status", env);
    expect(unrelated.handled).toBe(false);

    applyChatApexSetting(env, true);
    expect(isChatApexEnabled(env)).toBe(true);
  });

  it("renders statusApexTag only when apex is active and exposes /apex completions", () => {
    expect(statusApexTag({ apex: true })).toBe("⚡ apex");
    expect(statusApexTag({ apex: false })).toBeUndefined();
    expect(statusApexTag({ apex: undefined })).toBeUndefined();
    expect(slashArgChoices("/apex").map((c) => c.value)).toEqual(["on", "off", "status"]);
  });
});
