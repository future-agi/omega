// The step view's Try this call is a separate chunk (app/lazy-chunk.ts): it opens on a person's choice, so its code stays
// out of the page's initial load (build/budgets.mjs), and the step view shows its reading line while the chunk arrives.
// Source assertions; the budget itself is checked by the build (build/app-bundle.mjs).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

describe("Try this call in the step view", () => {
  it("loads TryCallView as a separate chunk, with a reading line while it loads", () => {
    const step = readFileSync(resolve(here, "StepView.tsx"), "utf8");
    const lazy = readFileSync(resolve(here, "../try-call/LazyTryCallView.tsx"), "utf8");
    expect(step).toContain('import { LazyTryCallView as TryCallView } from "../try-call/LazyTryCallView.js";');
    expect(step).not.toMatch(/^import (?!type )[^;]*from "\.\.\/try-call\/TryCallView\.js"/m);
    expect(lazy).toMatch(/lazyPart\([^;]*import\("\.\/TryCallView\.js"\)/);
    expect(lazy).not.toMatch(/^import (?!type )[^;]*from "\.\/TryCallView\.js"/m);
    expect(lazy).toMatch(/fallback=\{[^}]*role="status"/);
  });
});
