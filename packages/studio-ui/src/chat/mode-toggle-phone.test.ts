// At phone width the Chat / Graph bar takes its own row above the content, so it never covers the answer.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("the Chat / Graph bar at phone width", () => {
  it("the Chat/Graph bar flows above the content instead of floating over the answer", () => {
    const chat = readFileSync(new URL("./chat.css", import.meta.url), "utf8");
    const block = [...chat.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((found) => found[1]!).join("\n");
    expect(block).toMatch(/\.agent-graph-bar\s*\{[^}]*position:\s*static/);
    expect(block).toMatch(/\.agent-graph-bar\s*\{[^}]*order:\s*-1/);
  });

  it("the chat bar grows to hold its wrapped controls and wraps them, so the page stays as wide as the screen", () => {
    const chat = readFileSync(new URL("./chat.css", import.meta.url), "utf8");
    const block = [...chat.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((found) => found[1]!).join("\n");
    // The bar is a fixed 48 px row on a wide screen; wrapped on a phone it is taller, and the transcript must start below it.
    expect(block).toMatch(/\.chat-main\s*\{[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\) auto auto/);
    expect(block).toMatch(/\.bridge-chat > \.chat-main\s*\{[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\)/);
    expect(block).toMatch(/\.chat-bar \.run-bar-main\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(block).toMatch(/\.chat-bar \.preset-picker\s*\{[^}]*flex-wrap:\s*wrap/);
  });
});
