// Test plumbing for the LanceDB and FAISS examples: serve an in-process stand-in module when code
// imports an optional package that is not installed. `standInPackage` registers a module resolve
// hook for one bare specifier; every other specifier resolves as before. Pages never show this file.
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
