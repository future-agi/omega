import { expect, it } from "vitest";
import { variablesInCommand } from "./plugin-inline-code.js";

it.each(["a ", "sh -x ", "!", "^"])("answers soon for a very long line of %j", (part) => {
  const start = performance.now();
  const used = variablesInCommand("run", [part.repeat(100_000), "$ACME_TOKEN"]);
  if (part.includes(" ")) expect(used("ACME_TOKEN")).toBe(true);
  expect(performance.now() - start).toBeLessThan(4_000);
});
