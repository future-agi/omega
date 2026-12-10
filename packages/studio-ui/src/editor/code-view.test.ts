// Syntax inks must follow the same Studio tokens as the editor's surface, including system dark mode.
// Keep CodeMirror's real state/highlighting; replace only the DOM view so this runs in the Node unit suite.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HighlightStyle, highlightingFor, syntaxHighlighting } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { mountCodeEditor } from "./code-view.js";

const mounted = vi.hoisted(() => ({ state: undefined as EditorState | undefined }));
vi.mock("@codemirror/view", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codemirror/view")>();
  const View = vi.fn(function (options: { state: EditorState }) {
    mounted.state = options.state;
    return { state: options.state, focus() {}, destroy() {} };
  });
  // Inherit the real extension factories (nonce, attributes, listeners, etc.).
  Object.setPrototypeOf(View, actual.EditorView);
  Object.assign(View, { theme: vi.fn(actual.EditorView.theme) });
  return { ...actual, EditorView: View };
});
vi.mock("@codemirror/language", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codemirror/language")>();
  return { ...actual, syntaxHighlighting: vi.fn(actual.syntaxHighlighting) };
});

const dir = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.join(dir, "../theme/studio.css"), "utf8");
const tokens = (selector: string): Record<string, string> => {
  const at = css.indexOf(selector);
  expect(at).toBeGreaterThanOrEqual(0);
  const block = css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at));
  return Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((match) => [match[1], match[2]!.trim()]));
};
const themes = [
  ["light", tokens(":root {")],
  ["system dark", tokens(':root:not([data-theme="light"])')],
  ["explicit dark", tokens(':root[data-theme="dark"]')]
] as const;

function contrast(a: string, b: string): number {
  const luminance = (value: string) => {
    expect(value).toMatch(/^#(?:[\da-f]{3}|[\da-f]{6})$/i);
    const hex = value.length === 4 ? `#${[...value.slice(1)].map((c) => c + c).join("")}` : value;
    const [r, g, bl] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
      .map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

function editorStyle() {
  vi.mocked(syntaxHighlighting).mockClear();
  vi.mocked(EditorView.theme).mockClear();
  mountCodeEditor({} as HTMLElement, 'const value: Thing = true; // comment\nconst text = "hello"; const count = 42;', {
    nonce: "test-nonce", label: "Code", firstLine: 1, onChange() {}
  });
  expect(vi.mocked(syntaxHighlighting).mock.calls).toHaveLength(1);
  const highlight = vi.mocked(syntaxHighlighting).mock.calls[0]![0];
  expect(highlight).toBeInstanceOf(HighlightStyle);
  const style = highlight as HighlightStyle;
  expect(style.specs.length).toBeGreaterThan(0);
  // Check that these rules are actually attached to the mounted editor, not an unused palette.
  for (const spec of style.specs) {
    const tags = [spec.tag].flat();
    expect(highlightingFor(mounted.state!, tags)).toBe(style.style(tags));
  }
  const theme = vi.mocked(EditorView.theme).mock.calls.at(-1)![0];
  return { style, surface: theme["&"]!.background as string, text: theme["&"]!.color as string };
}

const resolve = (color: string, theme: Record<string, string>): string => {
  const variable = /^var\((--[a-z0-9-]+)\)$/.exec(color);
  if (!variable) return color;
  expect(theme[variable[1]!]).toBeDefined();
  return theme[variable[1]!]!;
};

describe("the code editor's syntax contrast", () => {
  it("uses Studio tokens for every syntax ink, retaining distinct highlight groups", () => {
    const { style, surface, text } = editorStyle();
    expect(surface).toBe("var(--surface)");
    expect(text).toBe("var(--text)");
    const inks = style.specs.flatMap((spec) => typeof spec.color === "string" ? [spec.color] : []);
    expect(new Set(inks).size).toBeGreaterThanOrEqual(4);
    for (const ink of inks) {
      expect(ink).toMatch(/^var\(--[a-z0-9-]+\)$/);
      for (const [, theme] of themes) resolve(ink, theme);
    }
  });

  for (const [name, theme] of themes) {
    it(`keeps every installed syntax ink at 4.5:1 on the editor surface in ${name}`, () => {
      const { style, surface, text } = editorStyle();
      const inks = [text, ...style.specs.flatMap((spec) => typeof spec.color === "string" ? [spec.color] : [])];
      const background = resolve(surface, theme);
      const low = inks.map((ink) => ({ ink, ratio: contrast(resolve(ink, theme), background) }))
        .filter(({ ratio }) => ratio < 4.5);
      expect(low.map(({ ink, ratio }) => `${ink}: ${ratio.toFixed(2)}:1`)).toEqual([]);
    });
  }
});
