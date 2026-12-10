// The released CLI inlines `pg` into its bundle, so the Postgres run store never resolves a package from wherever omega
// is installed. The release's load-site check (scripts/release/load-sites.mjs) runs on the built bundle; this test
// runs it on postgres-connection.ts as the bundle holds the module (transpiled, its static imports inlined), on every
// pull request, so a computed `import()` of pg cannot come back unseen.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..", "..");
const RESOLVER = "packages/studio/src/module-scope.ts";
const MODULE = "packages/studio/src/runs/postgres-connection.ts";

interface LoadSitesCheck {
  checkLoadSites(files: Readonly<Record<string, string>>, options: { readonly shipped: readonly string[] }): {
    readonly problems: readonly string[];
  };
}
interface Transpiler {
  readonly ModuleKind: { readonly ESNext: number };
  readonly ScriptTarget: { readonly ES2022: number };
  transpileModule(input: string, options: { readonly compilerOptions: Record<string, unknown>; readonly fileName: string }): { readonly outputText: string };
}

const STATIC_IMPORT = /^import\s+(?:[\w*{}\s,$]+\s+from\s+)?["'][^"']+["'];?$/;
const STATIC_EXPORT_FROM = /^export\s+(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s+from\s+["'][^"']+["'];?$/;

function asBundled(ts: Transpiler, relative: string): string {
  const js = ts.transpileModule(readFileSync(path.join(REPO, relative), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: relative
  }).outputText;
  const banner = `// ${relative.replace(/^packages\/([^/]+)\/src\//u, "packages/$1/dist/").replace(/\.ts$/u, ".js")}`;
  return [banner, ...js.split("\n").filter((line) => !STATIC_IMPORT.test(line.trim()) && !STATIC_EXPORT_FROM.test(line.trim()))].join("\n");
}

describe("the Postgres run store loads pg from the bundle, never from the user's tree", () => {
  it("postgres-connection has no load site outside the resolver: the release check finds no problem", async () => {
    const gate = (await import(pathToFileURL(path.join(REPO, "scripts", "release", "load-sites.mjs")).href)) as LoadSitesCheck;
    const rewrite = (await import(pathToFileURL(path.join(REPO, "scripts", "release", "rewrite-specifiers.mjs")).href)) as { loadTypeScript(): Transpiler };
    const ts = rewrite.loadTypeScript();
    const chunk = [RESOLVER, MODULE].map((relative) => asBundled(ts, relative)).join("\n");
    const result = gate.checkLoadSites({ "chunks/run-store.mjs": chunk }, { shipped: ["chunks/run-store.mjs"] });
    expect(result.problems).toEqual([]);
  });

  it("imports pg by a static literal specifier, so esbuild inlines it", () => {
    const source = readFileSync(path.join(REPO, MODULE), "utf8");
    expect(source).toMatch(/^import pg from "pg";$/mu);
    expect(source).not.toMatch(/import\(\s*specifier\s*\)/u);
  });
});
