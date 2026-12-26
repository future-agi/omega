// The graph module syntax check for langgraph.json TypeScript graphs (foreign-sources.ts). It is its own module so the CLI
// release bundle can swap in ./typescript-syntax-unavailable.ts, which holds no esbuild (packages/cli/scripts/bundle.mjs).
import { transformSync, type TransformFailure } from "esbuild";

const COMMONJS = /\b(?:require\s*\(|module\.exports|exports\.\w)|^\s*export\s*=|^\s*import\s+\w+\s*=\s*require/m;

/** Where the module's TypeScript does not parse, with the options the trusted Node child compiles it with; undefined when it does. */
export function typeScriptSyntaxFault(file: string, source: string): { readonly line: number | undefined } | undefined {
  try {
    transformSync(source, { loader: "ts", format: file.endsWith(".cts") && COMMONJS.test(source) ? "cjs" : "esm", target: "node22", logLevel: "silent" });
    return undefined;
  } catch (error: unknown) {
    const line = (error as Partial<TransformFailure> | undefined)?.errors?.[0]?.location?.line;
    return { line: typeof line === "number" && line > 0 ? line : undefined };
  }
}
