// On a phone the closed Run settings summary cuts its words with an ellipsis; a version pinned for the next run sits in its own
// part that does not shrink, so "v1 (pinned)" stays on screen while the assistant's name or the model is cut.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("the phone Run settings summary with a pinned version", () => {
  it("keeps the pin in a part of its own that the one-line cut does not take", () => {
    const bar = read("./RunSettingsBar.tsx"), css = read("../chat/chat.css");
    expect(bar).toContain('className="run-settings-summary-pin"');
    expect(css).toMatch(/\.chat-bar \.run-settings-summary\s*\{[^}]*display:\s*flex/);
    expect(css).toMatch(/\.chat-bar \.run-settings-summary-pin\s*\{[^}]*flex:\s*none/);
  });
});
