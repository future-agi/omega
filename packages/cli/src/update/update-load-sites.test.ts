// The release's load-site check (scripts/release/load-sites.mjs) on the update command's own modules, on every
// pull request. bundle.mjs runs that check on the built bundle and refuses to build one with a site outside the
// one resolver (packages/studio/src/module-scope.ts), but CI builds the bundle only in release.yml's manual dry
// run: a `process.execPath` in bundle-rollback.ts once passed every pull-request check while no install.sh bundle
// could be built. Each module is read as the bundle holds it: transpiled, under esbuild's module banner, with its
// static imports left out (the bundle inlines them); every other site gets the release's own verdict.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..", "..");
const RESOLVER = "packages/studio/src/module-scope.ts";

interface LoadSitesCheck {
  checkLoadSites(files: Readonly<Record<string, string>>, options: { readonly shipped: readonly string[] }): {
    readonly problems: readonly string[];
    readonly resolverSites: number;
  };
}
interface Transpiler {
  readonly ModuleKind: { readonly ESNext: number };
  readonly ScriptTarget: { readonly ES2022: number };
  transpileModule(input: string, options: { readonly compilerOptions: Record<string, unknown>; readonly fileName: string }): { readonly outputText: string };
}

const STATIC_IMPORT = /^import\s+(?:[\w*{}\s,$]+\s+from\s+)?["'][^"']+["'];?$/;
const STATIC_EXPORT_FROM = /^export\s+(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s+from\s+["'][^"']+["'];?$/;

/** One source module as a bundle chunk holds it: `// packages/<pkg>/dist/<file>.js`, then its code without static imports. */
function asBundled(ts: Transpiler, relative: string): string {
  const js = ts.transpileModule(readFileSync(path.join(REPO, relative), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: relative
  }).outputText;
  const banner = `// ${relative.replace(/^packages\/([^/]+)\/src\//u, "packages/$1/dist/").replace(/\.ts$/u, ".js")}`;
  return [banner, ...js.split("\n").filter((line) => !STATIC_IMPORT.test(line.trim()) && !STATIC_EXPORT_FROM.test(line.trim()))].join("\n");
}

async function releaseCheck(): Promise<{ readonly gate: LoadSitesCheck; readonly ts: Transpiler }> {
  const gate = (await import(pathToFileURL(path.join(REPO, "scripts", "release", "load-sites.mjs")).href)) as LoadSitesCheck;
  const rewrite = (await import(pathToFileURL(path.join(REPO, "scripts", "release", "rewrite-specifiers.mjs")).href)) as { loadTypeScript(): Transpiler };
  return { gate, ts: rewrite.loadTypeScript() };
}

const updateModules = (): readonly string[] =>
  readdirSync(HERE)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts"))
    .sort()
    .map((file) => `packages/cli/src/update/${file}`);

describe("the update command's modules start code only through the resolver (the release's load-site check)", () => {
  it("has no load site outside module-scope.ts: the bundle build would refuse one", async () => {
    const { gate, ts } = await releaseCheck();
    const modules = updateModules();
    expect(modules).toContain("packages/cli/src/update/bundle-rollback.ts");
    const chunk = [RESOLVER, ...modules].map((relative) => asBundled(ts, relative)).join("\n");
    const result = gate.checkLoadSites({ "chunks/update.mjs": chunk }, { shipped: ["chunks/update.mjs"] });
    expect(result.problems).toEqual([]);
    expect(result.resolverSites).toBeGreaterThan(0);
  });

  it("would refuse an update module that starts Node itself, as bundle-rollback.ts once did", async () => {
    const { gate, ts } = await releaseCheck();
    const planted = '// packages/cli/dist/update/planted.js\nimport { execFileSync } from "node:child_process";\nexecFileSync(process.execPath, ["kept/omega-launch.cjs", "--version"]);\n';
    const chunk = [asBundled(ts, RESOLVER), planted].join("\n");
    const result = gate.checkLoadSites({ "chunks/update.mjs": chunk }, { shipped: ["chunks/update.mjs"] });
    expect(result.problems).toEqual([
      expect.stringMatching(/\(packages\/cli\/dist\/update\/planted\.js\): process\.execPath \(node-executable\) starts JavaScript outside packages\/studio\/dist\/module-scope\.js/u)
    ]);
  });
});
