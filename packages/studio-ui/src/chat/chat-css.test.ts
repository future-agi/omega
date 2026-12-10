// Chat's styles are Chat's own (one build: Chat beside lane U2's story). Every stylesheet is global once bundled, so a
// class both chat.css and the story composer's input.css style is styled by both: Chat's full-width form took the
// story composer's inset, and Chat's message box took the story composer's border and shadow around its own field.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (file: string) => readFileSync(path.join(src, file), "utf8");

/** The classes a stylesheet's rules name (comments left out). */
function classesStyled(css: string): Set<string> {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{}]+(?=\{)/g) ?? [];
  return new Set(rules.filter((selector) => !selector.trim().startsWith("@")).flatMap((selector) => [...selector.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((match) => match[1]!)));
}

describe("Chat's styles", () => {
  it("name no class the story's composer styles (input/input.css)", () => {
    const story = classesStyled(read("input/input.css"));
    const shared = [...classesStyled(read("chat/chat.css"))].filter((name) => story.has(name) && name !== "button");
    expect(shared).toEqual([]);
  });

  it("are what Chat's message box wears: chat-composer, never the story's composer", () => {
    const markup = read("chat/Composer.tsx");
    expect(markup).toContain('className="chat-composer"');
    expect(markup).not.toMatch(/className="composer[" -]/);
  });
});
