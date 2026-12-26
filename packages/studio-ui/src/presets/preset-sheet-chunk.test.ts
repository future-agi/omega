// The settings sheet (PresetSheet.tsx, with its detail, editor and search) is a separate chunk (app/lazy-chunk.ts): it
// opens on a person's choice (an answer's ⋯ > Change settings…, or Presets beside the preset choice), so its code stays
// out of the page's initial load (build/budgets.mjs), and the sheet's place shows a loading panel while the chunk arrives.
// Source assertions; the budget itself is checked by the build (build/app-bundle.mjs).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(resolve(here, file), "utf8");

describe("the settings sheet", () => {
  it("loads PresetSheet as a separate chunk, with a loading panel while it loads", () => {
    const loader = read("LazyPresetSheet.tsx");
    expect(loader).toMatch(/lazyPart\([^;]*import\("\.\/PresetSheet\.js"\)/);
    expect(loader).not.toMatch(/^import (?!type )[^;]*from "\.\/PresetSheet\.js"/m);
    expect(loader).toContain("<Suspense");
  });

  it.each([["../app/workspace-actions.tsx", "../presets/"], ["PresetPicker.tsx", "./"]])("%s opens it through the lazy module, not a static import", (file, prefix) => {
    const source = read(file);
    expect(source).toContain(`import { LazyPresetSheet } from "${prefix}LazyPresetSheet.js";`);
    expect(source).not.toMatch(/^import (?!type )[^;]*from "[./]*(presets\/)?PresetSheet\.js"/m);
  });
});
