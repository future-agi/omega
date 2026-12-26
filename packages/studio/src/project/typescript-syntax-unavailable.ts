// The CLI release bundle's stand-in for ./typescript-syntax.ts. It imports no bundler library: packages/cli/scripts/bundle.mjs
// swaps it in for @omega/studio's dist/project/typescript-syntax.js, so the bundle ships no code that resolves other code at a
// name the project can influence. The graph module is not parsed at discovery here; a syntax error surfaces when the worker
// loads it with Node's type stripping, and that load error names the file.

/** Same signature as ./typescript-syntax.ts: discovery admits the module and the worker's load checks its syntax. */
export function typeScriptSyntaxFault(_file: string, _source: string): { readonly line: number | undefined } | undefined {
  return undefined;
}
