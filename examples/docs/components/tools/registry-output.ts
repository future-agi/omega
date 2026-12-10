// The output block under "A registry of your own": runs registry.ts (no model, no network) and prints
// each call's result.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { ToolExecutionContext } from "@omega/core";
import { main as example } from "./registry.ts";

export async function main(): Promise<string[]> {
  const result = await example({} as ToolExecutionContext); // execute() needs a context; these calls never touch it
  const shown = (each: { ok: boolean; content: unknown; error?: string }) =>
    each.ok ? `ok -> ${JSON.stringify(each.content)}` : `failed: ${each.error}`;
  return [
    `loose   add {"a":"2","b":3}: ${shown(result.loose)}`,
    `strict  add {"a":"2","b":3}: ${shown(result.strict)}`,
    `strict  subtract: ${shown(result.missing)}`,
    `offered: ${result.offered.join(", ")}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
