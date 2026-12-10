// The generative UI bundler resolves only a fixed list of React ids, and the CLI build's twin of it holds no esbuild.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const resolved: string[] = [];
vi.mock("node:module", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:module")>();
  return {
    ...original,
    createRequire: (from: string | URL) => {
      const real = original.createRequire(from);
      const wrapped = ((id: string) => real(id)) as NodeJS.Require;
      return Object.assign(wrapped, real, { resolve: Object.assign((id: string, options?: unknown) => { resolved.push(id); return real.resolve(id, options as never); }, real.resolve) });
    }
  };
});

const { bundleProjectUi } = await import("./bundle.js");
const bundleUnavailable = async (options: Parameters<typeof bundleProjectUi>[0]) => (await import("./bundle-unavailable.js")).bundleProjectUi(options);

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { resolved.length = 0; });

function project(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-ui-allow-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return root;
}
const ALLOWED = "react, react/jsx-runtime, react/jsx-dev-runtime, react-dom and react-dom/client";
const run = (root: string, file = "./ui.tsx") => bundleProjectUi({ projectRoot: root, ui: { agent: file }, uiConfig: {} });
const importing = (specifier: string) => project({ "ui.tsx": `import * as dep from ${JSON.stringify(specifier)};\nexport default { a: () => dep };\n` });

describe("the React allowlist", () => {
  it.each(["react/../../package.json", "react/cjs/react.development.js", "react-dom/server", "react-dom/../x"])(
    "refuses %s with an error naming the import and the allowed ids, and resolves nothing for it", async (specifier) => {
      const result = await run(importing(specifier));
      expect(result.bundles).toEqual([]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]!.message).toContain(specifier);
      expect(result.errors[0]!.message).toContain(`a UI component may import only ${ALLOWED}`);
      expect(resolved.filter((id) => id === specifier)).toEqual([]);
      expect(resolved.filter((id) => id.startsWith("react") && !["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client"].includes(id))).toEqual([]);
    });

  it.each(["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client"])("still builds a component importing %s", async (specifier) => {
    const result = await run(importing(specifier));
    expect(result.errors).toEqual([]);
    expect(result.bundles).toHaveLength(1);
  });

  it("caps a 500-character specifier in the error and keeps it printable", async () => {
    const long = `react/${"a".repeat(500)}`;
    const result = await run(importing(long));
    expect(result.errors).toHaveLength(1);
    const message = result.errors[0]!.message;
    expect(message).not.toContain(long);
    expect(message).toContain("…");
    expect(message).toContain(`a UI component may import only ${ALLOWED}`);
    expect(message.length).toBeLessThan(400);
  });

  it("replaces control characters in the specifier echoed by the error", async () => {
    const result = await run(importing("react/x\u0007\u001b[31m\u0000y"));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/u);
    expect(result.errors[0]!.message).toContain(`a UI component may import only ${ALLOWED}`);
  });
});

describe("the CLI build's bundler", () => {
  it("holds no esbuild: its source never names it", () => {
    const source = readFileSync(new URL("./bundle-unavailable.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/esbuild/u);
    expect(source).not.toMatch(/\b(?:require|resolve)\s*\(/u);
  });

  it("returns one plain error per ui entry and no bundle", async () => {
    const result = await bundleUnavailable({ projectRoot: "/nonexistent", ui: { agent: "./a.tsx", other: "./src/b.tsx" }, uiConfig: {} });
    expect(result.bundles).toEqual([]);
    expect(result.errors).toEqual([
      { name: "agent", file: "./a.tsx", message: "./a.tsx: Generative UI components build in omega dev from a clone; this CLI install does not include the UI bundler." },
      { name: "other", file: "./src/b.tsx", message: "./src/b.tsx: Generative UI components build in omega dev from a clone; this CLI install does not include the UI bundler." }
    ]);
  });

  it("caps a 500-character file name and replaces control characters in the message", async () => {
    const file = `./${"x".repeat(500)}\u0007\u001b.tsx`;
    const result = await bundleUnavailable({ projectRoot: "/nonexistent", ui: { agent: file }, uiConfig: {} });
    const message = result.errors[0]!.message;
    expect(message.length).toBeLessThan(300);
    expect(message).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/u);
    expect(message).toContain("this CLI install does not include the UI bundler.");
  });
});
