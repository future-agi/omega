// The graph module syntax check for langgraph.json TypeScript graphs (foreign-sources.ts). It is its own module so the CLI
// release bundle can swap in ./typescript-syntax-unavailable.ts, which holds no esbuild (packages/cli/scripts/bundle.mjs).
import { transformSync } from "esbuild";

const COMMONJS = /\b(?:require\s*\(|module\.exports|exports\.\w)|^\s*export\s*=|^\s*import\s+\w+\s*=\s*require/m;

/** true when the module's TypeScript parses, with the options the trusted Node child compiles it with. */
export function typeScriptSyntaxValid(file: string, source: string): boolean {
  try {
    transformSync(source, { loader: "ts", format: file.endsWith(".cts") && COMMONJS.test(source) ? "cjs" : "esm", target: "node22", logLevel: "silent" });
    return true;
  } catch {
    return false;
  }
}
