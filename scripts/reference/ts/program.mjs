import path from "node:path";
import ts from "typescript";

/** One TypeScript program over every entry of every package, with workspace specifiers mapped to source. */
export function createProgram(repoRoot, packages) {
  const paths = {};
  for (const pkg of packages) {
    for (const entry of pkg.entries) paths[entry.importPath] = [entry.file];
    // Deep imports the exports map does not name still resolve into src, like a workspace link would.
    paths[`${pkg.name}/*`] = [path.join(pkg.dir, "src", "*")];
  }
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    baseUrl: repoRoot,
    paths,
    jsx: ts.JsxEmit.ReactJSX,
    noEmit: true,
    skipLibCheck: true,
    allowJs: false,
    resolveJsonModule: true,
    esModuleInterop: true,
    strict: true,
    types: [],
  };
  const rootNames = [...new Set(packages.flatMap((p) => p.entries.map((e) => e.file)))];
  const program = ts.createProgram({ rootNames, options });
  return { program, checker: program.getTypeChecker(), ts };
}
