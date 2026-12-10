import { describe, expect, it } from "vitest";
import { activeSlashArg, filterSlashArgChoices, slashArgChoices, SLASH_ARG_COMMANDS } from "./slash-args.js";

describe("slash-args (S3 — pure)", () => {
  describe("activeSlashArg", () => {
    it("detects a pickable command once there is a space after it", () => {
      expect(activeSlashArg("/effort ")).toEqual({ command: "/effort", partial: "" });
      expect(activeSlashArg("/effort hi")).toEqual({ command: "/effort", partial: "hi" });
      expect(activeSlashArg("/theme da")).toEqual({ command: "/theme", partial: "da" });
      expect(activeSlashArg("/workflow org")).toEqual({ command: "/workflow", partial: "org" });
      expect(activeSlashArg("/route el")).toEqual({ command: "/route", partial: "el" });
      expect(activeSlashArg("/society-mode e")).toEqual({ command: "/society-mode", partial: "e" });
      expect(activeSlashArg("/mode ful")).toEqual({ command: "/mode", partial: "ful" });
    });

    it("is undefined while the command NAME is still being typed (no space → command menu owns it)", () => {
      expect(activeSlashArg("/eff")).toBeUndefined();
      expect(activeSlashArg("/effort")).toBeUndefined();
    });

    it("is undefined for commands without an argument picker", () => {
      expect(activeSlashArg("/help ")).toBeUndefined();
      expect(activeSlashArg("/unknown x")).toBeUndefined();
    });

    it("is undefined for plain (non-slash) text", () => {
      expect(activeSlashArg("just typing")).toBeUndefined();
      expect(activeSlashArg("@path")).toBeUndefined();
    });

    it("is case-insensitive on the command name", () => {
      expect(activeSlashArg("/EFFORT ")).toEqual({ command: "/effort", partial: "" });
    });
  });

  describe("filterSlashArgChoices", () => {
    it("returns all choices when nothing is typed", () => {
      const all = filterSlashArgChoices({ command: "/effort", partial: "" });
      expect(all.map((c) => c.value)).toEqual(["low", "medium", "high", "xhigh"]);
    });

    it("prefix-filters by the partial", () => {
      expect(filterSlashArgChoices({ command: "/effort", partial: "h" }).map((c) => c.value)).toEqual(["high"]);
      expect(filterSlashArgChoices({ command: "/theme", partial: "c" }).map((c) => c.value)).toEqual(["catppuccin-mocha", "color"]);
      expect(filterSlashArgChoices({ command: "/workflow", partial: "so" }).map((c) => c.value)).toEqual(["society"]);
      expect(filterSlashArgChoices({ command: "/society-mode", partial: "e" }).map((c) => c.value)).toEqual(["elastic"]);
      expect(filterSlashArgChoices({ command: "/details", partial: "v" }).map((c) => c.value)).toEqual(["verbose"]);
      expect(filterSlashArgChoices({ command: "/mode", partial: "full" }).map((c) => c.value)).toEqual(["full-access"]);
    });

    it("returns nothing for a non-matching partial (menu then closes)", () => {
      expect(filterSlashArgChoices({ command: "/effort", partial: "zzz" })).toEqual([]);
    });
  });

  describe("registry values are the REAL ones each command accepts (no theater)", () => {
    it("/effort -> low·medium·high·xhigh (operator-controls-surface)", () => {
      expect(slashArgChoices("/effort").map((c) => c.value)).toEqual(["low", "medium", "high", "xhigh"]);
    });
    it("/theme → ALL live themes incl. the 7 designer themes and legacy palettes (TUI_THEME_NAMES)", () => {
      expect(slashArgChoices("/theme").map((c) => c.value)).toEqual([
        "future-agi",
        "midnight-obsidian",
        "tokyo-night",
        "catppuccin-mocha",
        "nord-frost",
        "solarized-light",
        "paper-light",
        "color",
        "dark",
        "auto",
        "light",
        "plain",
        "forge",
        "nebula",
        "matrix",
        "ice"
      ]);
    });
    it("/skin → default·mono·neon·paper (App skin handler)", () => {
      expect(slashArgChoices("/skin").map((c) => c.value)).toEqual(["default", "mono", "neon", "paper"]);
    });
    it("/verbose aliases → verbose·compact (slash.ts verbosity)", () => {
      for (const command of ["/verbose", "/details", "/verbosity"]) {
        expect(slashArgChoices(command).map((c) => c.value)).toEqual(["verbose", "compact"]);
      }
    });
    it("/workflow aliases → elastic first, then compatibility/fixed routes (workflow-route-override)", () => {
      for (const command of ["/workflow", "/workflow-mode", "/route", "/routing"]) {
        expect(slashArgChoices(command).map((c) => c.value)).toEqual(["elastic", "auto", "direct", "organism", "society"]);
        expect(slashArgChoices(command)[0]).toEqual({
          value: "elastic",
          summary: "elastic - recommended adaptive team route",
        });
      }
    });
    it("/society-mode aliases → elastic first, fixed/compatibility/off after (slash.ts societyMode)", () => {
      for (const command of ["/society-mode", "/societymode", "/society_mode"]) {
        expect(slashArgChoices(command).map((c) => c.value)).toEqual(["elastic", "on", "auto", "off"]);
        expect(slashArgChoices(command)[0]?.summary).toContain("recommended adaptive");
      }
    });
    it("/fast → on·off·status (operator-controls-surface)", () => {
      expect(slashArgChoices("/fast").map((c) => c.value)).toEqual(["on", "off", "status"]);
    });
    it("/indicator aliases → braille·line·arc·circle·bounce·dots·pulse (ALL SPINNER_STYLES keys)", () => {
      for (const command of ["/indicator", "/spinner"]) {
        expect(slashArgChoices(command).map((c) => c.value)).toEqual(["braille", "line", "arc", "circle", "bounce", "dots", "pulse"]);
      }
    });
    it("/mode → default·auto-edit·plan·full-access (slash.ts mode)", () => {
      expect(slashArgChoices("/mode").map((c) => c.value)).toEqual(["default", "auto-edit", "plan", "full-access"]);
    });
    it("/import → hermes·openclaw — exactly what import-config detectImportSources reads", () => {
      expect(slashArgChoices("/import").map((c) => c.value)).toEqual(["hermes", "openclaw"]);
    });
    it("exposes the command set", () => {
      expect(SLASH_ARG_COMMANDS).toEqual([
        "/effort",
        "/theme",
        "/skin",
        "/verbose",
        "/details",
        "/verbosity",
        "/workflow",
        "/workflow-mode",
        "/route",
        "/routing",
        "/society-mode",
        "/societymode",
        "/society_mode",
        "/fast",
        "/indicator",
        "/spinner",
        "/mode",
        "/import"
      ]);
    });
  });
});
