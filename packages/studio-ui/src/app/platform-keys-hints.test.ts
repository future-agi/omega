// The page's key hints name one platform's keys: the composer's "earlier" hint and the answer card's send hint both
// come from the platform-key helper (a Linux browser read "⌘↑ earlier" beside "Ctrl ↵ send").
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { commandKeyLabel, sendKeyLabels } from "./platform-keys.js";

describe("the platform's command key", () => {
  it("KEYS-ONE-PLATFORM names Ctrl outside Apple platforms and ⌘ on them, as the send hint does", () => {
    expect(commandKeyLabel("Linux x86_64")).toBe("Ctrl");
    expect(commandKeyLabel("Win32")).toBe("Ctrl");
    expect(commandKeyLabel("MacIntel")).toBe("⌘");
    expect(commandKeyLabel("Linux x86_64")).toBe(sendKeyLabels("Linux x86_64")[0]);
  });

  it("KEYS-COMPOSER-HINT the composer's earlier hint takes the helper's key, not a hard-coded ⌘", () => {
    const composer = readFileSync(new URL("../input/Composer.tsx", import.meta.url), "utf8");
    expect(composer).not.toContain("<kbd>⌘</kbd><kbd>↑</kbd>");
    expect(composer).toMatch(/<kbd>\{commandKeyLabel\(\)\}<\/kbd><kbd>↑<\/kbd> earlier/);
  });
});
