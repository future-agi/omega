// The generative UI bundler against tiny fixture projects in the OS tmpdir. No network, no model.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bundleProjectUi } from "./bundle.js";

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function project(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-ui-bundle-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return root;
}
const TSX = `import * as React from "react";
import "./styles.css";
export default { weather: ({ city }: { city: string }) => <p className="w">Weather in {city}</p> };
`;
const CSS = ".w { color: rebeccapurple }\n";
const run = (projectRoot: string, ui: Record<string, string>, uiConfig = {}) => bundleProjectUi({ projectRoot, ui, uiConfig });

describe("bundleProjectUi", () => {
  it("bundles a TSX component file with its CSS import into one self-contained JS and a CSS body", async () => {
    const root = project({ "ui.tsx": TSX, "styles.css": CSS });
    const result = await run(root, { agent: "./ui.tsx" }, { shared: ["react"] });
    expect(result.errors).toEqual([]);
    expect(result.bundles).toHaveLength(1);
    const bundle = result.bundles[0]!;
    expect(bundle).toMatchObject({ name: "agent", file: "./ui.tsx" });
    expect(bundle.js).toContain("Weather in");
    expect(bundle.js).not.toMatch(/^\s*import\s.+from\s+["']/mu);
    expect(bundle.css).toContain("rebeccapurple");
    expect(bundle.hash).toMatch(/^[0-9a-f]{16,}$/u);
  });

  it("gives css null when the component imports none", async () => {
    const root = project({ "ui.jsx": `export default { a: () => null };` });
    const result = await run(root, { agent: "./ui.jsx" });
    expect(result.errors).toEqual([]);
    expect(result.bundles).toHaveLength(1);
    expect(result.bundles[0]!.css).toBeNull();
  });

  it("aliases react to Studio's copy: a project with no react builds, and a project's own react is not bundled", async () => {
    const bare = await run(project({ "ui.tsx": TSX, "styles.css": CSS }), { agent: "./ui.tsx" });
    expect(bare.errors).toEqual([]);
    expect(bare.bundles).toHaveLength(1);
    const marker = "PROJECT_OWN_REACT_MARKER_7731";
    const own = project({
      "ui.tsx": TSX, "styles.css": CSS,
      "node_modules/react/package.json": JSON.stringify({ name: "react", version: "0.0.0", main: "index.js" }),
      "node_modules/react/index.js": `module.exports = { marker: "${marker}", createElement() {} };`,
      "node_modules/react/jsx-runtime.js": `module.exports = { marker: "${marker}", jsx() {}, jsxs() {} };`
    });
    const result = await run(own, { agent: "./ui.tsx" });
    expect(result.errors).toEqual([]);
    expect(result.bundles[0]!.js).not.toContain(marker);
  });

  it("hashes by content: stable for the same sources, different when the JS or the CSS changes", async () => {
    const built = await run(project({ "ui.tsx": TSX, "styles.css": CSS }), { agent: "./ui.tsx" });
    expect(built.bundles).toHaveLength(1);
    const a = built.bundles[0]!;
    const same = (await run(project({ "ui.tsx": TSX, "styles.css": CSS }), { agent: "./ui.tsx" })).bundles[0]!;
    const js = (await run(project({ "ui.tsx": TSX.replace("Weather in", "Forecast for"), "styles.css": CSS }), { agent: "./ui.tsx" })).bundles[0]!;
    const css = (await run(project({ "ui.tsx": TSX, "styles.css": ".w { color: teal }\n" }), { agent: "./ui.tsx" })).bundles[0]!;
    expect(a.hash).toMatch(/^[0-9a-f]+$/u);
    expect(same.hash).toBe(a.hash);
    expect(js.hash).not.toBe(a.hash);
    expect(css.hash).not.toBe(a.hash);
  });

  it("reports a syntax error as an entry error naming the component file, and does not throw or drop the other entries", async () => {
    const root = project({ "bad.tsx": `export default { a: () => <p>oops </div> };`, "ui.tsx": TSX, "styles.css": CSS });
    const result = await run(root, { broken: "./bad.tsx", agent: "./ui.tsx" });
    expect(result.bundles.map((bundle) => bundle.name)).toEqual(["agent"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ name: "broken", file: "./bad.tsx" });
    expect(result.errors[0]!.message).toContain("bad.tsx");
  });

  it("reports a missing file as an entry error naming it", async () => {
    const result = await run(project({}), { agent: "./nowhere.tsx" });
    expect(result.bundles).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ name: "agent", file: "./nowhere.tsx" });
    expect(result.errors[0]!.message).toContain("nowhere.tsx");
  });

  it("refuses a component path that escapes the project root, without reading it", async () => {
    const outside = project({ "secret.tsx": `export default { leaked: () => null };` });
    const root = project({});
    const relative = path.relative(root, path.join(outside, "secret.tsx")).split(path.sep).join("/");
    for (const file of [relative, path.join(outside, "secret.tsx"), "../secret.tsx"]) {
      const result = await run(root, { agent: file });
      expect(result.bundles, file).toEqual([]);
      expect(result.errors, file).toHaveLength(1);
      expect(result.errors[0]!.file).toBe(file);
      expect(result.errors[0]!.message).toMatch(/inside the project/iu);
    }
  });

  it("refuses a component whose import reaches outside the project root", async () => {
    const outside = project({ "evil.ts": `export const leaked = "OUTSIDE_SECRET_5521";` });
    const root = project({ "ui.tsx": `import { leaked } from "${path.join(outside, "evil.ts").split(path.sep).join("/")}";\nexport default { a: () => leaked };` });
    const result = await run(root, { agent: "./ui.tsx" });
    expect(result.bundles.map((bundle) => bundle.js).join("")).not.toContain("OUTSIDE_SECRET_5521");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ name: "agent", file: "./ui.tsx" });
  });
});
