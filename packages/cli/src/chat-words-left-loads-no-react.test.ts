/** What runs before the full screen must not bring in React: the screen first chooses the form of React that fits its renderer. */
import { expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => [] as string[]);
vi.mock("react", async (original) => {
  loaded.push("react");
  return original();
});
vi.mock("ink", async (original) => {
  loaded.push("ink");
  return original();
});

it.each(["./chat-words-left.js", "./chat/session-controls.js", "./chat/key-question.js"])(
  "%s loads without it",
  async (file) => {
    await import(file);
    expect(loaded).toEqual([]);
  },
  60_000,
);
