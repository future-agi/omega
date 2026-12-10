// Test plumbing for the Kuzu Local examples, never shown on a page: serve an in-process stand-in
// module when code imports an optional package that is not installed. `standInPackage` registers a
// module resolve hook for one bare specifier; every other specifier resolves as before. Each test
// file runs in its own process, so the hook never reaches another file.
import { register } from "node:module";

const served = new Set<string>();

/** From now on, `import(specifier)` in this process loads `moduleUrl` instead. */
export function standInPackage(specifier: string, moduleUrl: string): void {
  if (served.has(specifier)) return;
  served.add(specifier);
  const hook =
    "export async function resolve(specifier, context, next) {" +
    ` if (specifier === ${JSON.stringify(specifier)}) return { url: ${JSON.stringify(moduleUrl)}, shortCircuit: true };` +
    " return next(specifier, context); }";
  register(`data:text/javascript,${encodeURIComponent(hook)}`);
}

/** Serve `stand-ins-kuzu-local.ts` wherever `import("kuzu")` runs in this process. */
export function standInKuzu(): void {
  standInPackage("kuzu", new URL("./stand-ins-kuzu-local.ts", import.meta.url).href);
}
